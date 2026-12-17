import { getAddress } from 'ethers'
import {
  VERIFIER_VERDICT,
  modelHash,
  serviceHash,
  type ServiceAuditedEvent,
  type VerifierVerdict,
  type VerifierVerdictName,
} from '@antseed/node/payments'
import { auditorRotationForModel } from './audit-assignment.js'
import { normalized } from './utils.js'
import { mapConcurrently } from './audit-concurrency.js'
import type { AuditCheckId } from './audit-checks.js'
import { isFreshConfirmation } from './same-check.js'
import type { TestTimingConfig } from './test-timing.js'

/**
 * One report as the confirmation helpers read it.
 * - `checkFlags`: penalizing check/flag bits carried by a V2 DIFF or billing FAULT (KBF V2 `checks`, or billing
 *   `faultFlags & ~observeMask`); 0 on non-DIFF/non-FAULT V2 reports, and absent on reports without per-check masks.
 * - `observedFlags`: observe-only billing check bits carried on a billing report (CLEAN, UNDETERMINED, or mixed
 *   FAULT); absent for every other contract.
 */
export type ReportEvent = ServiceAuditedEvent & { checkFlags?: number; observedFlags?: number }

/** The reads the confirmation helpers need from the KBF audits and results contracts. */
export interface EpochReportReader {
  queryServiceAudits(
    agentId: null, service: null, fromBlock?: number, toBlock?: number | 'latest',
  ): Promise<ReportEvent[]>
  firstBlockAtOrAfter(timestamp: number, floor?: number): Promise<number>
}

/**
 * Every auditor's latest report this epoch on one (agent, service, model), in the service's current
 * report round. The contract starts a new round whenever the service's verdict moves into or out of
 * DIFF, and reports from earlier rounds stop counting.
 */
export interface EpochReport {
  agentId: bigint
  serviceHash: string
  modelHash: string
  round: number
  /** Checksummed auditor address to its latest verdict this epoch. */
  byAuditor: Map<string, VerifierVerdict>
  /** Reports each verdict needed at its latest report (the contract raises SAME and UNDETERMINED while a DIFF is live). */
  required: Map<VerifierVerdict, number>
  /** Block of each verdict's first report in this round: a confirmer's turn counts from there. */
  firstReportBlock: Map<VerifierVerdict, number>
  /** Checksummed auditor address to its latest SAME or DIFF this epoch, in any round. UNDETERMINED is no opinion. */
  opinions: Map<string, VerifierVerdict>
  /** True when the contract reports per-check masks (V2 KBF / billing); absent without masks. */
  perCheck?: boolean
  /** Checksummed auditor address to its latest penalizing check mask in this round, when non-zero (V2). */
  checkFlags?: Map<string, number>
  /** Earliest block in this round where each penalizing check bit appeared. */
  firstCheckBlock?: Map<number, number>
  /** Checksummed auditor address to the observe-only bits of its latest report in this round, when it had any. */
  observations?: Map<string, number>
  /** Distinct auditors an observe-only bit needs (billing's `requiredFaultReports`); 0 or absent when nothing observes. */
  observationRequired?: number
  /** Block of the first report in this round that carried observe-only bits. */
  firstObservationBlock?: number
  /** Earliest block in this round where each observe-only check bit appeared. */
  firstObservedBlock?: Map<number, number>
}

export interface VerdictTally {
  verdict: VerifierVerdictName
  reports: number
  required: number
}

const VERDICT_NAMES: Record<number, VerifierVerdictName> = {
  [VERIFIER_VERDICT.SAME]: 'SAME',
  [VERIFIER_VERDICT.DIFF]: 'DIFF',
  [VERIFIER_VERDICT.UNDETERMINED]: 'UNDETERMINED',
}

/**
 * How long one auditor has to answer a waiting report. A report is confirmed by one auditor at a
 * time: when its time is up, the next auditor in the rotation is asked instead.
 */
export const CONFIRMATION_WINDOW_SECONDS = 12 * 60 * 60

/** Reads this epoch's `ServiceAudited` events, from the epoch's first block on. */
export async function loadEpochAuditEvents(input: {
  reader: EpochReportReader
  epochStartedAt: number
  /** Lower bound for the block search, e.g. the contract's deployment block. */
  deploymentBlock?: number
}): Promise<ReportEvent[]> {
  const fromBlock = await input.reader.firstBlockAtOrAfter(input.epochStartedAt, input.deploymentBlock ?? 0)
  return input.reader.queryServiceAudits(null, null, fromBlock, 'latest')
}

/** This epoch's reports, as `epochReports` replays them from `loadEpochAuditEvents`. */
export async function loadEpochReports(input: Parameters<typeof loadEpochAuditEvents>[0]): Promise<Map<string, EpochReport>> {
  return epochReports(await loadEpochAuditEvents(input))
}

/** This epoch's disputed sellers, as `disputedSellers`; empty when the chain can't be read, since they only annotate the overview. */
export async function loadDisputedSellers(input: Parameters<typeof loadEpochAuditEvents>[0]): Promise<Set<string>> {
  try {
    return disputedSellers(await loadEpochReports(input))
  } catch {
    return new Set()
  }
}

/** One auditor's latest report on a service and model this epoch, in whatever round it was made. */
export interface OwnReport {
  verdict: VerifierVerdict
  round: number
  blockNumber: number
  logIndex: number
  /** The transaction it was sent in: the ledger finds the audit behind it by this. */
  transactionHash?: string
  /** Every check bit the report named (`ReportEvent.checkFlags` and `observedFlags`); absent on events without masks. */
  flags?: number
}

/** `auditor`'s latest report this epoch on each service and model, in any report round, keyed by `reportKey`. */
export function ownLatestReports(events: readonly ReportEvent[], auditor: string): Map<string, OwnReport> {
  const me = getAddress(auditor)
  const reports = new Map<string, OwnReport>()
  for (const event of events) {
    if (getAddress(event.auditor) !== me) continue
    const key = reportKey(event.agentId, event.serviceHash, event.modelHash)
    const current = reports.get(key)
    if (current && (current.blockNumber > event.blockNumber
      || (current.blockNumber === event.blockNumber && current.logIndex > event.logIndex))) continue
    const masked = event.checkFlags !== undefined || event.observedFlags !== undefined
    reports.set(key, {
      verdict: event.verdict, round: event.round, blockNumber: event.blockNumber, logIndex: event.logIndex, transactionHash: event.transactionHash,
      ...(masked ? { flags: (event.checkFlags ?? 0) | (event.observedFlags ?? 0) } : {}),
    })
  }
  return reports
}

export function reportKey(agentId: bigint, service: string, model: string): string {
  return `${serviceKey(agentId, service)}:${normalized(model)}`
}

/**
 * Replays `ServiceAudited` events, in block order, into each auditor's latest report per service and
 * model, keeping only each service's latest report round (what the contract still counts).
 */
export function epochReports(
  events: readonly ReportEvent[],
  options: { observationRequired?: number | null } = {},
): Map<string, EpochReport> {
  const latestRound = new Map<string, number>()
  const opinions = new Map<string, Map<string, VerifierVerdict>>()
  for (const event of events) {
    const service = serviceKey(event.agentId, event.serviceHash)
    latestRound.set(service, Math.max(latestRound.get(service) ?? 0, event.round))
    if (event.verdict !== VERIFIER_VERDICT.SAME && event.verdict !== VERIFIER_VERDICT.DIFF) continue
    const key = reportKey(event.agentId, event.serviceHash, event.modelHash)
    const byAuditor = opinions.get(key) ?? new Map<string, VerifierVerdict>()
    byAuditor.set(getAddress(event.auditor), event.verdict)
    opinions.set(key, byAuditor)
  }
  const reports = new Map<string, EpochReport>()
  for (const event of events) {
    if (event.round !== latestRound.get(serviceKey(event.agentId, event.serviceHash))) continue
    const key = reportKey(event.agentId, event.serviceHash, event.modelHash)
    let report = reports.get(key)
    if (!report) {
      report = {
        agentId: event.agentId,
        serviceHash: event.serviceHash,
        modelHash: event.modelHash,
        round: event.round,
        byAuditor: new Map(),
        required: new Map(),
        firstReportBlock: new Map(),
        opinions: opinions.get(key) ?? new Map(),
        observations: new Map(),
        observationRequired: options.observationRequired ?? 0,
      }
      reports.set(key, report)
    }
    const auditor = getAddress(event.auditor)
    report.byAuditor.set(auditor, event.verdict)
    // A later report replaces the auditor's earlier one on chain, its check and observe-only bits included.
    if (event.checkFlags !== undefined) {
      report.perCheck = true
      report.checkFlags ??= new Map()
      report.firstCheckBlock ??= new Map()
      if (event.checkFlags !== 0) {
        report.checkFlags.set(auditor, event.checkFlags)
        recordFirstBitBlocks(report.firstCheckBlock, event.checkFlags, event.blockNumber)
      } else {
        report.checkFlags.delete(auditor)
      }
    }
    const observed = event.observedFlags ?? 0
    if (observed !== 0) {
      report.observations!.set(auditor, observed)
      report.firstObservationBlock ??= event.blockNumber
      report.firstObservedBlock ??= new Map()
      recordFirstBitBlocks(report.firstObservedBlock, observed, event.blockNumber)
    } else {
      report.observations!.delete(auditor)
    }
    report.required.set(event.verdict, event.required)
    if (!report.firstReportBlock.has(event.verdict)) report.firstReportBlock.set(event.verdict, event.blockNumber)
  }
  return reports
}

function recordFirstBitBlocks(byBit: Map<number, number>, flags: number, blockNumber: number): void {
  for (let bit = 0; bit < 16; bit += 1) {
    if ((flags & (1 << bit)) !== 0 && !byBit.has(bit)) byBit.set(bit, blockNumber)
  }
}

function countBits(masks: ReadonlyMap<string, number> | undefined, revoked?: ReadonlySet<string>): Map<number, number> {
  const counts = new Map<number, number>()
  if (!masks) return counts
  for (const [auditor, flags] of masks) {
    if (revoked?.has(auditor)) continue
    for (let bit = 0; bit < 16; bit += 1) {
      if ((flags & (1 << bit)) !== 0) counts.set(bit, (counts.get(bit) ?? 0) + 1)
    }
  }
  return counts
}

/** Each verdict reported on the service this epoch: distinct auditors reporting it now, and reports it needs. */
export function verdictTallies(report: EpochReport, revoked?: ReadonlySet<string>): VerdictTally[] {
  const tallies: VerdictTally[] = []
  for (const [verdict, required] of report.required) {
    const name = VERDICT_NAMES[verdict]
    if (!name) continue
    let reports: number
    if (report.perCheck && verdict === VERIFIER_VERDICT.DIFF) {
      // V2 DIFF / billing FAULT counts each check bit independently against `required`.
      const counts = [...countBits(report.checkFlags, revoked).values()]
      const awaiting = counts.filter((count) => count < required)
      reports = awaiting.length > 0 ? Math.max(...awaiting) : counts.length > 0 ? Math.max(...counts) : 0
    } else {
      reports = [...report.byAuditor.values()].filter((entry) => entry === verdict).length
    }
    tallies.push({ verdict: name, reports, required })
  }
  return tallies.sort((left, right) => left.verdict.localeCompare(right.verdict))
}

function waitingTallies(report: EpochReport, revoked?: ReadonlySet<string>): VerdictTally[] {
  return verdictTallies(report, revoked).filter((tally) => tally.reports > 0 && tally.reports < tally.required)
}

/** V2 penalizing check/flag bits with at least one auditor and fewer than they need; 0 without per-check masks. */
export function waitingCheckFlags(report: EpochReport, revoked?: ReadonlySet<string>): number {
  if (!report.perCheck) return 0
  const required = report.required.get(VERIFIER_VERDICT.DIFF) ?? 0
  if (required <= 0) return 0
  let waiting = 0
  for (const [bit, count] of countBits(report.checkFlags, revoked)) if (count < required) waiting |= 1 << bit
  return waiting
}

/** The observe-only bits some auditor reported and that still have fewer auditors than they need. */
export function waitingObservations(report: EpochReport, revoked?: ReadonlySet<string>): number {
  const required = report.observationRequired ?? 0
  if (required <= 0) return 0
  let waiting = 0
  for (const [bit, count] of countBits(report.observations, revoked)) if (count < required) waiting |= 1 << bit
  return waiting
}

function isWaiting(report: EpochReport, revoked?: ReadonlySet<string>): boolean {
  return waitingTallies(report, revoked).length > 0 || waitingObservations(report, revoked) !== 0
}

/** Whether two auditors gave opposite opinions on this service and model this epoch, in any round. */
function isDisputed(report: EpochReport): boolean {
  return new Set(report.opinions.values()).size > 1
}

/** Key of one seller and model in `disputedSellers`. */
export function disputeKey(agentId: bigint | string, model: string): string {
  return `${agentId}:${normalized(model)}`
}

/** The sellers and models (`disputeKey`, by model hash) two auditors gave opposite opinions on this epoch. */
export function disputedSellers(reports: ReadonlyMap<string, EpochReport>): Set<string> {
  const disputed = new Set<string>()
  for (const report of reports.values()) {
    if (isDisputed(report)) disputed.add(disputeKey(report.agentId, report.modelHash))
  }
  return disputed
}

function earliestBitBlocks(bits: number, firstByBit: ReadonlyMap<number, number> | undefined, fallback: number | undefined): number[] {
  if (bits === 0) return []
  const blocks: number[] = []
  if (firstByBit) {
    for (let bit = 0; bit < 16; bit += 1) {
      if ((bits & (1 << bit)) !== 0) {
        const block = firstByBit.get(bit)
        if (block !== undefined) blocks.push(block)
      }
    }
  }
  if (blocks.length === 0 && fallback !== undefined) blocks.push(fallback)
  return blocks
}

/** The block the report's waiting started in: the earliest first report of a verdict or observation that still waits. */
function waitingSinceBlock(report: EpochReport, revoked?: ReadonlySet<string>): number {
  const waiting = new Set(waitingTallies(report, revoked).map((tally) => tally.verdict))
  const blocks: number[] = []
  for (const [verdict, block] of report.firstReportBlock) {
    if (!waiting.has(VERDICT_NAMES[verdict]!)) continue
    if (report.perCheck && verdict === VERIFIER_VERDICT.DIFF) {
      blocks.push(...earliestBitBlocks(waitingCheckFlags(report, revoked), report.firstCheckBlock, block))
    } else {
      blocks.push(block)
    }
  }
  blocks.push(...earliestBitBlocks(waitingObservations(report, revoked), report.firstObservedBlock, report.firstObservationBlock))
  return Math.min(...blocks)
}

/** The blocks whose timestamps `pendingConfirmations` needs. */
export function waitingReportBlocks(reports: ReadonlyMap<string, EpochReport>, revoked?: ReadonlySet<string>): number[] {
  const blocks = new Set<number>()
  for (const report of reports.values()) {
    // Disputed reports too: an opinion of a revoked auditor does not count, so one may not be disputed after all.
    if (isWaiting(report, revoked)) blocks.add(waitingSinceBlock(report, revoked))
  }
  return [...blocks]
}

/** Unix seconds of each block; a block the node cannot return is an error, so no two auditors work out different turns. */
export async function loadBlockTimestamps(
  reader: { getBlock(block: number): Promise<{ timestamp: number } | null> },
  blocks: readonly number[],
): Promise<Map<number, number>> {
  const timestamps = await mapConcurrently(blocks, SETTLED_READ_CONCURRENCY, async (block) => {
    const header = await reader.getBlock(block)
    if (!header) throw new Error(`block ${block} of an earlier report is unavailable`)
    return [block, header.timestamp] as const
  })
  return new Map(timestamps)
}

/**
 * A report on one seller's service that still waits for more auditors this epoch, and who is to
 * confirm it. A seller gets at most two opinions per model and epoch: one auditor confirms at a
 * time, the first in the model's rotation (`auditorRotationForModel`) that has not reported on it,
 * and each has `CONFIRMATION_WINDOW_SECONDS` before the next one is asked instead. Once two auditors
 * disagree nobody else is asked: the SAME stands.
 */
export interface PendingConfirmation {
  model: string
  modelHash: string
  agentId: bigint
  serviceHash: string
  /** The report round the waiting reports were made in. */
  round: number
  /** Verdicts with at least one report and fewer than they need. */
  waiting: VerdictTally[]
  /** V2 penalizing check/flag bits still awaiting quorum (`waitingCheckFlags`); 0 without per-check masks. */
  waitingChecks: number
  /** Observe-only billing check bits with at least one auditor and fewer than they need (`waitingObservations`). */
  observing: number
  /** Auditors that reported on this service and model this epoch. */
  reporters: string[]
  /** Two auditors gave opposite opinions this epoch, so nobody else is asked. */
  disputed: boolean
  /** The auditor whose turn it is; null when the report is disputed or every approved auditor has reported. */
  confirmer: string | null
  /** True when `auditor` is to audit this seller now. */
  mine: boolean
}

/**
 * Reports waiting for a confirmation this epoch, for the models this CLI audits. `auditors` are the
 * auditors approved at the epoch's start, and `auditedModels` every audited model, as for the
 * round-robin assignment.
 */
export function pendingConfirmations(input: {
  reports: ReadonlyMap<string, EpochReport>
  epoch: string | number | bigint
  /** Unix seconds of the blocks in `waitingReportBlocks(reports)`. Without one, the first confirmer's turn never ends. */
  blockTimestamps?: ReadonlyMap<number, number>
  /** Auditors revoked this epoch (`revokedSinceEpochStart`): they can no longer submit, so they are never asked. */
  revoked?: ReadonlySet<string>
  /** Unix seconds. */
  now: number
  auditor: string
  auditors: readonly string[]
  auditedModels: readonly string[]
  /** Models whose reports are considered; default `auditedModels`. */
  models?: readonly string[]
  /** A dry run's `verifier.testTiming`; without it, each confirmer has the rules' turn. */
  timing?: TestTimingConfig | null
}): PendingConfirmation[] {
  const me = getAddress(input.auditor)
  const modelsByHash = new Map((input.models ?? input.auditedModels).map((model) => [normalized(modelHash(model)), model]))
  const pending: PendingConfirmation[] = []
  const rotations = new Map<string, string[]>()
  for (const report of input.reports.values()) {
    const model = modelsByHash.get(normalized(report.modelHash))
    if (!model) continue
    const waiting = waitingTallies(report, input.revoked)
    const waitingChecks = waitingCheckFlags(report, input.revoked)
    const observing = waitingObservations(report, input.revoked)
    if (waiting.length === 0 && observing === 0) continue
    const reporters = [...report.byAuditor.keys()]
    const reported = new Set([...reporters, ...report.opinions.keys()])
    // A revoked auditor's opinion does not count toward the two a seller gets: after a revocation the
    // waiting report gets one more confirmer, instead of every remaining auditor being asked in turn
    // for a result `submit` would then drop as a third opinion.
    const counted = [...report.opinions].filter(([auditor]) => !input.revoked?.has(auditor)).map(([, verdict]) => verdict)
    const disputed = new Set(counted).size > 1
    // Without per-check masks a seller gets at most two opinions; with them each bit is counted by itself, so disjoint masks keep
    // scheduling confirmers until a bit reaches quorum.
    const twoOpinions = counted.length >= 2 && !(report.perCheck && (waitingChecks !== 0 || observing !== 0))
    // The rotation depends only on the model and the epoch's inputs, so it is computed once per model.
    let rotation = rotations.get(model)
    if (rotation === undefined) {
      rotation = auditorRotationForModel(model, {
        auditors: input.auditors, epoch: input.epoch, availableModels: input.auditedModels,
      })
      rotations.set(model, rotation)
    }
    const confirmer = disputed || twoOpinions ? null : confirmerOnTurn(
      rotation.filter((auditor) => !reported.has(auditor) && !input.revoked?.has(auditor)),
      input.blockTimestamps?.get(waitingSinceBlock(report, input.revoked)),
      input.now,
      input.timing?.confirmationWindowSeconds ?? CONFIRMATION_WINDOW_SECONDS,
    )
    pending.push({
      model,
      modelHash: report.modelHash,
      agentId: report.agentId,
      serviceHash: report.serviceHash,
      round: report.round,
      waiting,
      waitingChecks,
      observing,
      reporters,
      disputed,
      confirmer,
      mine: confirmer === me,
    })
  }
  return pending.sort((left, right) => (
    left.model.localeCompare(right.model)
    || (left.agentId < right.agentId ? -1 : left.agentId > right.agentId ? 1 : 0)
    || left.serviceHash.localeCompare(right.serviceHash)
  ))
}

/** Whose turn it is, counted from the first report in chain time; the turns start over after the last candidate. */
function confirmerOnTurn(candidates: readonly string[], reportedAt: number | undefined, now: number, windowSeconds: number): string | null {
  if (candidates.length === 0) return null
  const elapsed = reportedAt === undefined ? 0 : Math.max(0, now - reportedAt)
  return candidates[Math.floor(elapsed / windowSeconds) % candidates.length]!
}

/** The on-chain reads `dropSettledConfirmations` needs. */
export interface SettledConfirmationReader {
  reportRound(agentId: bigint, serviceHash: string): Promise<number>
  /** `flags`: the penalizing check bits recorded with a DIFF (FAULT); `modelHash`: the model it was recorded under. */
  serviceStatusByHash(agentId: bigint, serviceHash: string): Promise<{
    verdict: VerifierVerdict; epoch: bigint; flags?: number; modelHash?: string
  }>
}

/**
 * Drops waiting reports there is nothing left to confirm for, read from the contract:
 * - the service's report round moved past them (a DIFF was given or cleared, or an auditor was
 *   revoked, after they were made), so the contract no longer counts them;
 * - every waiting verdict is already the service's verdict recorded this epoch for the model, e.g. an auditor
 *   resubmitting its DIFF after another auditor confirmed it, with every waiting check bit among the recorded ones
 *   (each bit is confirmed by itself, and a newly confirmed one merges into the recorded DIFF), and no observe-only bit
 *   waits (an observation needs its own auditors whatever verdict is recorded).
 * Only the entries this auditor would act on are read.
 */
export async function dropSettledConfirmations(
  pending: readonly PendingConfirmation[],
  reader: SettledConfirmationReader,
  epoch: bigint,
): Promise<PendingConfirmation[]> {
  const checked = await mapConcurrently(pending, SETTLED_READ_CONCURRENCY, async (entry) => {
    if (!entry.mine) return entry
    const [round, status] = await Promise.all([
      reader.reportRound(entry.agentId, entry.serviceHash),
      reader.serviceStatusByHash(entry.agentId, entry.serviceHash),
    ])
    if (round > entry.round) return null
    const recorded = VERDICT_NAMES[status.verdict]
    const sameModel = status.modelHash === undefined || normalized(status.modelHash) === normalized(entry.modelHash)
    if (status.epoch === epoch && sameModel && entry.observing === 0
      && (entry.waitingChecks & ~(status.flags ?? 0)) === 0
      && entry.waiting.every((tally) => tally.verdict === recorded)) return null
    return entry
  })
  return checked.filter((entry): entry is PendingConfirmation => entry !== null)
}

/** Sellers whose confirmation status is read at the same time (two reads each). */
const SETTLED_READ_CONCURRENCY = 8

export interface ConfirmationTarget {
  agentId: bigint
  /** The service name the waiting reports are for. */
  service: string
  waiting: VerdictTally[]
  /**
   * Unix seconds of this auditor's latest report on this service and model this epoch, from a report
   * round the contract no longer counts; null when it has not reported on it this epoch.
   */
  ownReportedAt: number | null
  /**
   * For a waiting DIFF: the checks that flagged it in the first auditor's published evidence (`same-check.ts`),
   * read before the seller is audited, and Unix seconds of that report. Unset until `verifier run` read them.
   */
  firstChecks?: AuditCheckId[]
  firstReportedAt?: number
}

/**
 * Whether a result this auditor already has for the seller answers its waiting confirmation once
 * submitted: it is for the reported service and newer than this auditor's last report on it. An
 * older result was already submitted, in a round the contract no longer counts, and a result for
 * another service adds nothing to this service's tally; either way the seller is audited again.
 */
export function localResultAnswersConfirmation(
  target: ConfirmationTarget,
  local: {
    service: string
    completedAt: number
    /** Its earliest request on the auditor's clock (`earliestAuditorTime`); null or absent: not fresh. */
    firstRequestAt?: number | null
    decided?: readonly AuditCheckId[] | 'undecided-confirmation'
    /** The checks it flagged (`flaggedSummaryChecks`). */
    flagged?: readonly AuditCheckId[]
  } | null,
  /** A dry run's `verifier.testTiming`; without it, the rules' confirmation delay. */
  timing?: TestTimingConfig | null,
): boolean {
  if (!local || normalized(local.service) !== normalized(target.service)) return false
  // It answers when a check this confirmation repeats flagged again (its DIFF goes out), or when every check it
  // repeats decided (its SAME may go out). A confirmation that ran and left one open is retried by the epoch plan
  // within its attempts instead, so it counts as an answer here.
  if (target.firstChecks && local.decided !== undefined && local.decided !== 'undecided-confirmation') {
    const decided = local.decided
    const flaggedAgain = target.firstChecks.some((check) => local.flagged?.includes(check) ?? false)
    if (!flaggedAgain && !target.firstChecks.every((check) => decided.includes(check))) return false
  }
  // A confirmation is fresh material: its earliest request at least an hour after the report it answers, the same
  // test submit makes. An audit that overlapped the cutoff, or reused batches from before it, is not. An undecided
  // confirmation is never sent: it answers by its used-up attempts alone, whatever its time, or a confirmation with
  // no timed request would be audited again in every run.
  if (target.firstReportedAt !== undefined && local.decided !== 'undecided-confirmation'
    && !isFreshConfirmation(local.firstRequestAt, target.firstReportedAt, timing)) return false
  return target.ownReportedAt === null || local.completedAt > target.ownReportedAt
}

/**
 * The confirmations a model's run must cover, by seller agent id: the service each waiting report
 * is for, among the model's configured service names. Only confirmations that are `mine`; a report
 * for a service name this CLI does not audit under the model cannot be confirmed by it.
 */
export function confirmationTargetsByModel(
  pending: readonly PendingConfirmation[],
  servicesFor: (model: string) => readonly string[],
): Map<string, Map<string, ConfirmationTarget>> {
  const byModel = new Map<string, Map<string, ConfirmationTarget>>()
  for (const entry of pending) {
    if (!entry.mine) continue
    const service = servicesFor(entry.model).find((name) => normalized(serviceHash(name)) === normalized(entry.serviceHash))
    if (!service) continue
    let agents = byModel.get(entry.model)
    if (!agents) {
      agents = new Map()
      byModel.set(entry.model, agents)
    }
    const key = entry.agentId.toString()
    if (!agents.has(key)) agents.set(key, { agentId: entry.agentId, service, waiting: entry.waiting, ownReportedAt: null })
  }
  return byModel
}

export function describeTallies(tallies: readonly VerdictTally[]): string {
  return tallies.map((tally) => `${tally.verdict} ${tally.reports}/${tally.required}`).join(', ')
}

/** A waiting entry's verdict tallies and, when any, its observe-only bits waiting for another auditor. */
export function describePending(entry: Pick<PendingConfirmation, 'waiting' | 'observing'>, bitNames: (flags: number) => string): string {
  const parts = entry.waiting.length > 0 ? [describeTallies(entry.waiting)] : []
  if (entry.observing !== 0) parts.push(`observed ${bitNames(entry.observing)} waits for another auditor`)
  return parts.join(', ')
}

/**
 * After a submission: for each of `auditor`'s results under `modelHash` this epoch, how many
 * auditors report its verdict and how many it needs.
 */
export function ownResultTallies(input: {
  reports: ReadonlyMap<string, EpochReport>
  auditor: string
  modelHash: string
}): Array<{ agentId: bigint; serviceHash: string; tally: VerdictTally }> {
  const me = getAddress(input.auditor)
  const results: Array<{ agentId: bigint; serviceHash: string; tally: VerdictTally }> = []
  for (const report of input.reports.values()) {
    if (normalized(report.modelHash) !== normalized(input.modelHash)) continue
    const own = report.byAuditor.get(me)
    const tally = own === undefined ? undefined : verdictTallies(report).find((entry) => entry.verdict === VERDICT_NAMES[own])
    if (tally) results.push({ agentId: report.agentId, serviceHash: report.serviceHash, tally })
  }
  return results.sort((left, right) => (left.agentId < right.agentId ? -1 : left.agentId > right.agentId ? 1 : 0))
}

function serviceKey(agentId: bigint, service: string): string {
  return `${agentId}:${normalized(service)}`
}
