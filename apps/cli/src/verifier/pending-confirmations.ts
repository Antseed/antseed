import { getAddress, ZeroHash } from 'ethers'
import {
  VERIFIER_VERDICT,
  modelHash,
  serviceHash,
  type ServiceAuditedEvent,
  type VerifierVerdict,
  type VerifierVerdictName,
} from '@antseed/node/payments'
import { auditorRotationForModel } from './audit-assignment.js'
import { isOwnAgent, type AgentOperator } from './own-agents.js'
import { normalized } from './utils.js'
import { mapConcurrently } from './audit-concurrency.js'
import { AUDIT_CHECK_IDS, type AuditCheckId } from './audit-checks.js'
import { isChannelReport, isOnline } from './channel/reports.js'
import { ChainUnreadableError } from './errors.js'
import { isFreshConfirmation } from './same-check.js'
import type { TestTimingConfig } from './test-timing.js'

/**
 * One report as the confirmation helpers read it.
 * - `auditor`: the key that sent it; `reporter`: the payout address it counts for, absent when that is the key itself.
 *   The contract counts distinct payouts, so keys that share one are one voter (`voterOf`).
 * - `checkFlags`: the check bits a DIFF names (KBF V2 `checks`), 0 on any other verdict; absent on reports without
 *   per-check masks.
 * - `observedFlags`: the observe-only check bits a billing report of any verdict carries. They tell one report from
 *   another (`ownLatestReports`), but nobody is asked to confirm them.
 * - `reportedAt`: Unix seconds when the auditor channel showed the report, which was before its block. It counts as
 *   reported from then on.
 * - `requiredByCheck`: the reports each check bit needs, where the contract sets them per check; else each needs `required`.
 * - `raised`: each test that flagged with the check bits it raised, on a report only the auditor channel has.
 */
export type ReportEvent = Omit<ServiceAuditedEvent, 'round' | 'reporter' | 'checks'> & {
  round: number
  reporter?: string
  checkFlags?: number
  observedFlags?: number
  requiredByCheck?: readonly number[]
  reportedAt?: number
  raised?: Readonly<Record<string, number>>
}

/** Who a report counts for, checksummed: its payout address, or the key that sent it when it names none. */
export function voterOf(event: Pick<ReportEvent, 'auditor' | 'reporter'>): string {
  return getAddress(event.reporter ?? event.auditor)
}

/** The reads the confirmation helpers need from the KBF audits and results contracts. */
export interface EpochReportReader {
  queryServiceAudits(
    fromBlock?: number, toBlock?: number | 'latest',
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
  /** Voter (`voterOf`) to its latest verdict this epoch. */
  byAuditor: Map<string, VerifierVerdict>
  /** Reports each verdict needed at its latest report (the contract raises SAME and UNDETERMINED while a DIFF is live). */
  required: Map<VerifierVerdict, number>
  /** Reports each check bit of a DIFF needs, where the contract sets them per check (`ReportEvent.requiredByCheck`). */
  requiredByCheck?: readonly number[]
  /** Block of each verdict's first report in this round: a confirmer's turn counts from there. */
  firstReportBlock: Map<VerifierVerdict, number>
  /** Voter to its latest SAME or DIFF this epoch, in any round. UNDETERMINED is no opinion. */
  opinions: Map<string, VerifierVerdict>
  /** Voter to the keys that sent its opinions: a voter's opinion counts while one of them is not revoked. */
  opinionAuditors?: Map<string, Set<string>>
  /** True when the reports carry per-check masks (KBF V2); absent without masks. */
  perCheck?: boolean
  /** Voter to the check mask of its latest report in this round, when it is a DIFF. */
  checkFlags?: Map<string, number>
  /** Earliest block in this round where each check bit appeared. */
  firstCheckBlock?: Map<number, number>
  /** Block to the earliest time a report in it was shared (`ReportEvent.reportedAt`), which stands for the block's own. */
  sharedAt?: Map<number, number>
  /**
   * An auditor signed an UNDETERMINED in the auditor channel after another one's DIFF. Both go on-chain together, and
   * only there is the next auditor asked.
   */
  undecided?: true
}

export interface VerdictTally {
  verdict: VerifierVerdictName
  reports: number
  required: number
}

export const VERDICT_NAMES: Record<number, VerifierVerdictName> = {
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
  return input.reader.queryServiceAudits(fromBlock, 'latest')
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

/** One voter's latest report on a service and model this epoch, in whatever round it was made. */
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

/**
 * The latest report this epoch that counts for `auditor` (its payout address, `voterOf`) on each service and model, in
 * any report round, keyed by `reportKey`. A report of another key with the same payout is its own.
 */
export function ownLatestReports(events: readonly ReportEvent[], auditor: string): Map<string, OwnReport> {
  const me = getAddress(auditor)
  const reports = new Map<string, OwnReport>()
  for (const event of events) {
    if (voterOf(event) !== me) continue
    const key = reportKey(event.agentId, event.serviceHash, event.modelHash)
    const current = reports.get(key)
    if (current && (current.blockNumber > event.blockNumber
      || (current.blockNumber === event.blockNumber && current.logIndex > event.logIndex))) continue
    reports.set(key, {
      verdict: event.verdict, round: event.round, blockNumber: event.blockNumber, logIndex: event.logIndex, transactionHash: event.transactionHash,
      ...(event.checkFlags !== undefined ? { flags: event.checkFlags | (event.observedFlags ?? 0) } : {}),
    })
  }
  return reports
}

export function reportKey(agentId: bigint, service: string, model: string): string {
  return `${serviceKey(agentId, service)}:${normalized(model)}`
}

/**
 * Replays `ServiceAudited` events, in block order, into each voter's latest report per service and
 * model, keeping only each service's latest report round (what the contract still counts). Reports sent by a key in
 * `revoked` no longer count and are left out, but still tell the round.
 */
export function epochReports(
  events: readonly ReportEvent[],
  options: { revoked?: ReadonlySet<string> } = {},
): Map<string, EpochReport> {
  const counts = (event: ReportEvent) => !options.revoked?.has(getAddress(event.auditor))
  const latestRound = new Map<string, number>()
  const opinions = new Map<string, Map<string, VerifierVerdict>>()
  const opinionAuditors = new Map<string, Map<string, Set<string>>>()
  for (const event of events) {
    const service = serviceKey(event.agentId, event.serviceHash)
    latestRound.set(service, Math.max(latestRound.get(service) ?? 0, event.round))
    if (!counts(event) || (event.verdict !== VERIFIER_VERDICT.SAME && event.verdict !== VERIFIER_VERDICT.DIFF)) continue
    const key = reportKey(event.agentId, event.serviceHash, event.modelHash)
    const byAuditor = opinions.get(key) ?? new Map<string, VerifierVerdict>()
    byAuditor.set(voterOf(event), event.verdict)
    opinions.set(key, byAuditor)
    const senders = opinionAuditors.get(key) ?? new Map<string, Set<string>>()
    senders.set(voterOf(event), (senders.get(voterOf(event)) ?? new Set()).add(getAddress(event.auditor)))
    opinionAuditors.set(key, senders)
  }
  const reports = new Map<string, EpochReport>()
  for (const event of events) {
    if (!counts(event) || event.round !== latestRound.get(serviceKey(event.agentId, event.serviceHash))) continue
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
        opinionAuditors: opinionAuditors.get(key) ?? new Map(),
      }
      reports.set(key, report)
    }
    if (event.reportedAt !== undefined) {
      report.sharedAt ??= new Map()
      report.sharedAt.set(event.blockNumber, Math.min(event.reportedAt, report.sharedAt.get(event.blockNumber) ?? Infinity))
    }
    const voter = voterOf(event)
    // An answer that stays in the channel names no audit.
    if (event.verdict === VERIFIER_VERDICT.UNDETERMINED && isChannelReport(event) && event.transactionHash !== ZeroHash
      && [...report.byAuditor].some(([other, verdict]) => other !== voter && verdict === VERIFIER_VERDICT.DIFF)) report.undecided = true
    report.byAuditor.set(voter, event.verdict)
    // A later report replaces the voter's earlier one on chain, its check bits included.
    if (event.checkFlags !== undefined) {
      report.perCheck = true
      report.checkFlags ??= new Map()
      report.firstCheckBlock ??= new Map()
      if (event.checkFlags !== 0) {
        report.checkFlags.set(voter, event.checkFlags)
        recordFirstBitBlocks(report.firstCheckBlock, event.checkFlags, event.blockNumber)
      } else {
        report.checkFlags.delete(voter)
      }
      // A check whose last support was withdrawn waits anew once it is reported again.
      for (const bit of report.firstCheckBlock.keys()) if (!checkCounts(report).has(bit)) report.firstCheckBlock.delete(bit)
    }
    report.required.set(event.verdict, event.required)
    if (event.requiredByCheck) report.requiredByCheck = event.requiredByCheck
    if (!report.firstReportBlock.has(event.verdict)) report.firstReportBlock.set(event.verdict, event.blockNumber)
  }
  return reports
}

function recordFirstBitBlocks(byBit: Map<number, number>, flags: number, blockNumber: number): void {
  for (const bit of bitsOf(flags)) if (!byBit.has(bit)) byBit.set(bit, blockNumber)
}

function bitsOf(flags: number): number[] {
  return Array.from({ length: 16 }, (_, bit) => bit).filter((bit) => (flags & (1 << bit)) !== 0)
}

/** How many voters' DIFFs name each check bit. */
function checkCounts(report: EpochReport): Map<number, number> {
  const counts = new Map<number, number>()
  for (const flags of report.checkFlags?.values() ?? []) {
    for (const bit of bitsOf(flags)) counts.set(bit, (counts.get(bit) ?? 0) + 1)
  }
  return counts
}

/** How many reports a check bit of a DIFF needs. */
function requiredFor(report: EpochReport, bit: number): number {
  return report.requiredByCheck?.[bit] ?? report.required.get(VERIFIER_VERDICT.DIFF) ?? 0
}

/** Each verdict reported on the service this epoch: distinct voters reporting it now, and reports it needs. */
export function verdictTallies(report: EpochReport): VerdictTally[] {
  const tallies: VerdictTally[] = []
  for (const [verdict, requiredReports] of report.required) {
    let required = requiredReports
    const name = VERDICT_NAMES[verdict]
    if (!name) continue
    let reports: number
    if (report.perCheck && verdict === VERIFIER_VERDICT.DIFF) {
      // The contract counts each check bit of a DIFF by itself, against its own number. A bit that waits comes first.
      const counts = [...checkCounts(report)].map(([bit, count]) => ({ count, needed: requiredFor(report, bit) }))
      const awaiting = counts.filter(({ count, needed }) => count < needed)
      const shown = (awaiting.length > 0 ? awaiting : counts).sort((left, right) => right.count - left.count)[0]
      reports = shown?.count ?? 0
      required = shown?.needed ?? required
    } else {
      reports = [...report.byAuditor.values()].filter((entry) => entry === verdict).length
    }
    tallies.push({ verdict: name, reports, required })
  }
  return tallies.sort((left, right) => left.verdict.localeCompare(right.verdict))
}

function waitingTallies(report: EpochReport): VerdictTally[] {
  return verdictTallies(report).filter((tally) => tally.reports > 0 && tally.reports < tally.required)
}

/** The check bits of a DIFF with at least one voter and fewer than they need; 0 without per-check masks. */
export function waitingCheckFlags(report: EpochReport): number {
  let waiting = 0
  for (const [bit, count] of checkCounts(report)) if (count < requiredFor(report, bit)) waiting |= 1 << bit
  return waiting
}

function isWaiting(report: EpochReport): boolean {
  return waitingTallies(report).length > 0
}

/** Whether a DIFF that names `checks` is recorded with one report, and waits for nobody: none of them needs more. */
export function isProvenAlone(report: EpochReport, checks: number): boolean {
  return checks !== 0 && bitsOf(checks).every((bit) => requiredFor(report, bit) === 1)
}

/**
 * Whether a DIFF that names `checks` waits for no other auditor: none of them needs one, one that does has its reports, a
 * SAME disagrees, or the other auditor stayed undecided.
 */
export function isDiffAnswered(report: EpochReport, checks: number): boolean {
  return isProvenAlone(report, checks) || isDisputed(report) || report.undecided === true || [...checkCounts(report)].some(([bit, count]) => (
    (checks & (1 << bit)) !== 0 && requiredFor(report, bit) > 1 && count >= requiredFor(report, bit)
  ))
}

/** Whether two auditors' opinions end the asking: they contradict each other, or their DIFFs confirm every check. */
export function isSettled(report: EpochReport): boolean {
  return isDisputed(report) || (report.opinions.size >= 2 && waitingCheckFlags(report) === 0)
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

/** The block the report's waiting started in: the earliest first report of a verdict (for a DIFF, of a check) that still waits. */
function waitingSinceBlock(report: EpochReport): number {
  const waiting = new Set(waitingTallies(report).map((tally) => tally.verdict))
  const blocks: number[] = []
  for (const [verdict, block] of report.firstReportBlock) {
    if (!waiting.has(VERDICT_NAMES[verdict]!)) continue
    const ofChecks = verdict === VERIFIER_VERDICT.DIFF
      ? bitsOf(waitingCheckFlags(report)).flatMap((bit) => report.firstCheckBlock?.get(bit) ?? [])
      : []
    blocks.push(...(ofChecks.length > 0 ? ofChecks : [block]))
  }
  return Math.min(...blocks)
}

/** The agents whose operators `pendingConfirmations` needs. */
export function waitingReportAgents(reports: ReadonlyMap<string, EpochReport>): bigint[] {
  return [...new Set([...reports.values()].filter(isWaiting).map((report) => report.agentId))]
}

/** The blocks whose timestamps `pendingConfirmations` needs. */
export function waitingReportBlocks(reports: ReadonlyMap<string, EpochReport>): number[] {
  const blocks = new Set<number>()
  for (const report of reports.values()) {
    // Disputed reports too: an opinion of a revoked auditor does not count, so one may not be disputed after all.
    if (isWaiting(report)) blocks.add(waitingSinceBlock(report))
  }
  return [...blocks]
}

/** Unix seconds of each block; a block the node cannot return is an RPC error, so no two auditors work out different turns. */
export async function loadBlockTimestamps(
  reader: { getBlock(block: number): Promise<{ timestamp: number } | null> },
  blocks: readonly number[],
): Promise<Map<number, number>> {
  const timestamps = await mapConcurrently(blocks, SETTLED_READ_CONCURRENCY, async (block) => {
    const header = await reader.getBlock(block)
    if (!header) throw new ChainUnreadableError(`block ${block} of an earlier report is unavailable`)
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
  /** The check bits still waiting for another auditor (`waitingCheckFlags`); 0 without per-check masks. */
  waitingChecks: number
  /** Voters that reported on this service and model this epoch. */
  reporters: string[]
  /** Two auditors gave opposite opinions this epoch, so nobody else is asked. */
  disputed: boolean
  /** The auditor whose turn it is; null when the report is disputed or every other approved auditor has reported or owns the seller. */
  confirmer: string | null
  /** True when `auditor` is to audit this seller now. */
  mine: boolean
  /** Unix seconds when the confirmer's turn passes to another auditor; null when it does not. */
  turnEndsAt: number | null
  /** Unix seconds when the confirmer took this on (`TakenTurn`), while that keeps its turn. */
  turnSince?: number
  /**
   * Another auditor reported on it too without settling it, and nobody is left to ask: every other one has reported, owns
   * the seller, or is out of reach and in no turn it took on.
   */
  nobodyLeft: boolean
}

/** A confirmation an auditor took on when it was asked, as it told the others in the auditor channel. */
export interface TakenTurn {
  auditor: string
  modelHash: string
  agentId: string
  serviceHash: string
  /** Unix seconds. */
  since: number
}

/**
 * Reports waiting for a confirmation this epoch, for the models this CLI audits. `auditors` are the
 * auditors approved at the epoch's start, and `auditedModels` every audited model, as for the
 * round-robin assignment.
 *
 * With `payoutByAuditor` (each auditor's payout address at the epoch), an auditor whose payout already reported is never
 * asked: the contract counts payouts, so its report would replace that one instead of confirming it. Auditors with one
 * payout share one slot per cycle; if its first key misses a turn, later cycles rotate to its next active sibling key.
 * With `agentOperators`, an auditor is never asked about its own operator's seller (`isOwnAgent`): the contract would
 * leave its result out.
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
  /** Checksummed auditor address to its payout address at the epoch; an auditor not in it is its own. */
  payoutByAuditor?: ReadonlyMap<string, string>
  /** Who runs the agents of the waiting reports (`waitingReportAgents`); an agent not in it is nobody's own. */
  agentOperators?: ReadonlyMap<bigint, AgentOperator>
  auditedModels: readonly string[]
  /** Models whose reports are considered; default `auditedModels`. */
  models?: readonly string[]
  /** A dry run's `verifier.testTiming`; without it, each confirmer has the rules' turn. */
  timing?: TestTimingConfig | null
  /**
   * Every auditor that posted in the auditor channel this epoch to its newest post. One that has gone quiet there
   * (`isOnline`) is not asked, and a report only the channel has is asked of nobody who never posted.
   */
  lastPostAt?: ReadonlyMap<string, number>
  /**
   * The confirmations auditors took on. While it can still be asked, the last one to take a report on keeps it for a whole
   * window: an auditor that was passed over and comes back does not get the turn back in the middle of the other's audit.
   * After that the next one in the rotation is asked.
   */
  turns?: readonly TakenTurn[]
}): PendingConfirmation[] {
  const me = getAddress(input.auditor)
  const payoutOf = (auditor: string) => input.payoutByAuditor?.get(getAddress(auditor)) ?? getAddress(auditor)
  const modelsByHash = new Map((input.models ?? input.auditedModels).map((model) => [normalized(modelHash(model)), model]))
  const pending: PendingConfirmation[] = []
  const rotations = new Map<string, string[]>()
  for (const report of input.reports.values()) {
    const model = modelsByHash.get(normalized(report.modelHash))
    if (!model) continue
    const waiting = waitingTallies(report)
    if (waiting.length === 0) continue
    const waitingChecks = waitingCheckFlags(report)
    const reporters = [...report.byAuditor.keys()]
    const reported = new Set([...reporters, ...report.opinions.keys()])
    // A revoked auditor's opinion does not count toward the two a seller gets: after a revocation the
    // waiting report gets one more confirmer, instead of every remaining auditor being asked in turn
    // for a result `submit` would then drop as a third opinion.
    const counted = [...report.opinions].filter(([voter]) => !opinionRevoked(report, voter, input.revoked)).map(([, verdict]) => verdict)
    const disputed = new Set(counted).size > 1
    // A seller gets at most two opinions. The contract counts each check by itself, so two DIFFs that name different
    // checks confirm neither: the next auditor is asked until one check has its reports.
    const twoOpinions = counted.length >= 2 && waitingChecks === 0
    // The rotation depends only on the model and the epoch's inputs, so it is computed once per model.
    let rotation = rotations.get(model)
    if (rotation === undefined) {
      rotation = auditorRotationForModel(model, {
        auditors: input.auditors, epoch: input.epoch, availableModels: input.auditedModels,
      })
      rotations.set(model, rotation)
    }
    const since = waitingSinceBlock(report)
    const onChannelOnly = isChannelReport({ blockNumber: since })
    const isPresent = (auditor: string) => {
      const lastPostAt = input.lastPostAt?.get(auditor)
      return lastPostAt === undefined ? !onChannelOnly : isOnline(lastPostAt, input.now)
    }
    const canStillReport = disputed || twoOpinions || report.undecided ? [] : rotation.filter((auditor) => (
      !reported.has(payoutOf(auditor)) && !input.revoked?.has(auditor)
      && !isOwnAgent(input.agentOperators?.get(report.agentId), auditor, payoutOf(auditor))
    ))
    const eligible = canStillReport.filter(isPresent)
    const windowSeconds = input.timing?.confirmationWindowSeconds ?? CONFIRMATION_WINDOW_SECONDS
    const key = reportKey(report.agentId, report.serviceHash, report.modelHash)
    const turns = (input.turns ?? [])
      .filter((turn) => reportKey(BigInt(turn.agentId), turn.serviceHash, turn.modelHash) === key)
      .sort((left, right) => right.since - left.since || left.auditor.localeCompare(right.auditor))
    const taken = turns.find((turn) => eligible.includes(turn.auditor) && input.now - turn.since < windowSeconds)
    const last = turns[0]
    const isOnTurn = (auditor: string) => turns.some((turn) => turn.auditor === auditor && input.now - turn.since < windowSeconds)
    const turn = taken ? { confirmer: taken.auditor, endsAt: eligible.length > 1 ? taken.since + windowSeconds : null } : last
      ? confirmerOnTurn(keysByPayout(rotationAfter(last.auditor, rotation, payoutOf).filter((auditor) => eligible.includes(auditor)), payoutOf),
        Math.min(last.since + windowSeconds, input.now), input.now, windowSeconds)
      : confirmerOnTurn(keysByPayout(eligible, payoutOf), report.sharedAt?.get(since) ?? input.blockTimestamps?.get(since), input.now, windowSeconds)
    const confirmer = turn?.confirmer ?? null
    pending.push({
      model,
      modelHash: report.modelHash,
      agentId: report.agentId,
      serviceHash: report.serviceHash,
      round: report.round,
      waiting,
      waitingChecks,
      reporters,
      disputed,
      confirmer,
      mine: confirmer === me,
      turnEndsAt: turn?.endsAt ?? null,
      ...(taken ? { turnSince: taken.since } : {}),
      nobodyLeft: reporters.length > 1 && !canStillReport.some((auditor) => isPresent(auditor) || isOnTurn(auditor)),
    })
  }
  return pending.sort((left, right) => (
    left.model.localeCompare(right.model)
    || (left.agentId < right.agentId ? -1 : left.agentId > right.agentId ? 1 : 0)
    || left.serviceHash.localeCompare(right.serviceHash)
  ))
}

/** Whether every key that sent `voter`'s opinions is revoked. Without the keys (`opinionAuditors`) the voter is its own key. */
function opinionRevoked(report: EpochReport, voter: string, revoked: ReadonlySet<string> | undefined): boolean {
  if (!revoked || revoked.size === 0) return false
  const senders = report.opinionAuditors?.get(voter)
  return senders ? [...senders].every((auditor) => revoked.has(auditor)) : revoked.has(voter)
}

/** `rotation` from the auditor after `last` on; those that share its payout address come at the end, `last` itself after them. */
function rotationAfter(last: string, rotation: readonly string[], payoutOf: (auditor: string) => string): string[] {
  const next = rotation.indexOf(last) + 1
  const order = [...rotation.slice(next), ...rotation.slice(0, next)]
  const isSibling = (auditor: string) => payoutOf(auditor) === payoutOf(last)
  return [...order.filter((auditor) => !isSibling(auditor)), ...order.filter(isSibling)]
}

/**
 * Groups eligible `auditors` by payout address in rotation order: each operator gets one slot per cycle,
 * and if its first key misses a turn, the next cycle rotates to its next active sibling key.
 */
function keysByPayout(auditors: readonly string[], payoutOf: (auditor: string) => string): string[][] {
  const groups = new Map<string, string[]>()
  for (const auditor of auditors) {
    const payout = payoutOf(auditor)
    const list = groups.get(payout)
    if (list) list.push(auditor)
    else groups.set(payout, [auditor])
  }
  return [...groups.values()]
}

/**
 * Whose turn it is and when it ends (never with one key), counted from the first report in chain time; later cycles
 * advance to sibling keys of each payout.
 */
function confirmerOnTurn(
  groups: readonly (readonly string[])[], reportedAt: number | undefined, now: number, windowSeconds: number,
): { confirmer: string; endsAt: number | null } | null {
  if (groups.length === 0) return null
  const elapsed = reportedAt === undefined ? 0 : Math.max(0, now - reportedAt)
  const turn = Math.floor(elapsed / windowSeconds)
  const keys = groups[turn % groups.length]!
  const cycle = Math.floor(turn / groups.length)
  return {
    confirmer: keys[cycle % keys.length]!,
    endsAt: reportedAt === undefined || groups.flat().length === 1 ? null : reportedAt + (turn + 1) * windowSeconds,
  }
}

/** The on-chain reads `dropSettledConfirmations` needs. */
export interface SettledConfirmationReader {
  reportRound(agentId: bigint, serviceHash: string): Promise<number>
  /** `flags`: the check bits recorded with a DIFF; `modelHash`: the model it was recorded under. */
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
 *   (each bit is confirmed by itself, and a newly confirmed one merges into the recorded DIFF).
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
    if (status.epoch === epoch && sameModel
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
  /**
   * The other contract's confirmation of the same seller and model on another service name. A run audits a seller on one
   * service, so `verifier run` takes this one once the confirmation before it has its answer.
   */
  next?: ConfirmationTarget
}

/**
 * The waiting reports of both audit contracts, by model and seller. A seller both wait for on one service is audited once
 * for both: the audit repeats every check either report names, and its report time is the later one, so its material is
 * fresh for each. Every contract reads only its own checks of it (`scopeConfirmation`). On two services, the first
 * contract's comes first and keeps the other as `next`.
 */
export function mergeConfirmationTargets(
  contracts: ReadonlyArray<ReadonlyMap<string, ReadonlyMap<string, ConfirmationTarget>>>,
): Map<string, Map<string, ConfirmationTarget>> {
  const merged = new Map<string, Map<string, ConfirmationTarget>>()
  for (const targets of contracts) {
    for (const [model, agents] of targets) {
      const into = merged.get(model) ?? new Map<string, ConfirmationTarget>()
      for (const [agentId, target] of agents) {
        const earlier = into.get(agentId)
        into.set(agentId, earlier ? mergeTargets(earlier, target) : target)
      }
      merged.set(model, into)
    }
  }
  return merged
}

function mergeTargets(first: ConfirmationTarget, second: ConfirmationTarget): ConfirmationTarget {
  if (normalized(first.service) !== normalized(second.service)) return { ...first, next: second }
  const latest = (...times: Array<number | null | undefined>): number | null => (
    times.reduce<number | null>((max, time) => (typeof time === 'number' && (max === null || time > max) ? time : max), null)
  )
  const checks = new Set([...first.firstChecks ?? [], ...second.firstChecks ?? []])
  const reportedAt = latest(first.firstReportedAt, second.firstReportedAt)
  return {
    ...first,
    waiting: [...first.waiting, ...second.waiting],
    // A result answers both only when it is newer than this auditor's last report on either contract.
    ownReportedAt: latest(first.ownReportedAt, second.ownReportedAt),
    ...(checks.size > 0 ? { firstChecks: AUDIT_CHECK_IDS.filter((check) => checks.has(check)) } : {}),
    ...(reportedAt !== null ? { firstReportedAt: reportedAt } : {}),
  }
}

/**
 * The confirmation a run audits a seller for: the first, or its `next` when only that one's service can be audited now,
 * so a contract waiting on a service the seller no longer offers never keeps the other's report waiting. The first stays
 * behind it.
 */
export function auditableConfirmation(target: ConfirmationTarget, canAudit: (service: string) => boolean): ConfirmationTarget {
  const { next, ...first } = target
  return next && !canAudit(first.service) && canAudit(next.service) ? { ...next, next: first } : target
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

/** The service name a waiting report is for, among the model's configured ones; undefined when this CLI cannot confirm it. */
function supportedService(
  entry: Pick<PendingConfirmation, 'model' | 'serviceHash'>, servicesFor: (model: string) => readonly string[],
): string | undefined {
  return servicesFor(entry.model).find((name) => normalized(serviceHash(name)) === normalized(entry.serviceHash))
}

/**
 * When the first turn of the confirmations this auditor can run ends, in chain time; null when none waits. Every supported
 * service counts, also one `confirmationTargetsByModel` leaves to a later run: its turn ends all the same.
 */
export function firstConfirmationEnd(
  pending: ReadonlyArray<Pick<PendingConfirmation, 'mine' | 'model' | 'serviceHash' | 'turnEndsAt'>>,
  servicesFor: (model: string) => readonly string[],
  epochEndsAt: number,
): number | null {
  const mine = pending.filter((entry) => entry.mine && supportedService(entry, servicesFor) !== undefined)
  return mine.length === 0 ? null : Math.min(epochEndsAt, ...mine.map((entry) => entry.turnEndsAt ?? Infinity))
}

/**
 * Whether this auditor's own first look answers a report that names no check to repeat: a SAME waiting for the second one
 * that replaces a live DIFF, or an UNDETERMINED. Any finished one of the reported service does, also one that ended
 * without a result, so the seller is not paid for again while it waits to be submitted. One this auditor already
 * reported, in a round the contract no longer counts, does not (`finishedAt`, unset when it is not known).
 */
export function firstLookAnswersConfirmation(
  target: Pick<ConfirmationTarget, 'service' | 'ownReportedAt'>,
  cell: { action: string; result: { service: string } | null } | undefined,
  finishedAt: number | undefined,
): boolean {
  if (cell?.action !== 'done') return false
  if (!cell.result) return true
  return normalized(cell.result.service) === normalized(target.service)
    && (target.ownReportedAt === null || finishedAt === undefined || finishedAt > target.ownReportedAt)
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
    const service = supportedService(entry, servicesFor)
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

/**
 * After a submission: for each result under `modelHash` this epoch that counts for `auditor` (its payout address,
 * `voterOf`), how many voters report its verdict and how many it needs.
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
