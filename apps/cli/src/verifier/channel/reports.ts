import { getAddress, ZeroHash } from 'ethers'
import { VERIFIER_VERDICT, type ModelAuditedEvent, type VerifierVerdict } from '@antseed/node/payments'
import type { ReportEvent } from '../pending-confirmations.js'
import type { V2ReportSource } from '../run-chain.js'
import { normalized } from '../utils.js'
import type { ConfirmAnswer, ConfirmTurn, SignedAudit } from './messages.js'

/**
 * Makes the auditor channel's reports look like the contract's, so everything that plans, confirms and submits reads
 * both the same way (`V2ReportSource`): a signed audit that is not on-chain yet is one report per result, and an answer
 * that stays in the channel is an UNDETERMINED.
 */

/** A channel report shared at Unix second `t` is in "block" `FIRST_CHANNEL_BLOCK + t`: after every real one, in order. */
const FIRST_CHANNEL_BLOCK = 1_000_000_000_000

/** Whether only the auditor channel has the report. Its `transactionHash` is then its audit's evidence hash. */
export function isChannelReport(event: { blockNumber: number }): boolean {
  return event.blockNumber >= FIRST_CHANNEL_BLOCK
}

/** An auditor is online while its newest post is younger than this. */
export const ONLINE_SECONDS = 60 * 60

export function isOnline(lastPostAt: number | undefined, now: number): boolean {
  return lastPostAt !== undefined && now - lastPostAt < ONLINE_SECONDS
}

/** How long an audit waits for an answer before it goes out alone. */
export const ANSWER_SECONDS = 24 * 60 * 60

/** When the audit has waited long enough for an answer: one shared in the epoch's last day does not wait at all. */
export function overdueAt({ finishedAt }: Pick<SignedAudit, 'finishedAt'>, epochEndsAt: number): number {
  return Math.max(finishedAt, Math.min(finishedAt + ANSWER_SECONDS, epochEndsAt - ANSWER_SECONDS))
}

/** How long an overdue audit can still be sent. By then two auditors have had their hour to do it. */
export const LAPSE_SECONDS = 2 * 60 * 60

/**
 * Whether nobody could send the audit in time. It is then out everywhere: it does not count, is not sent and is not held,
 * and its auditor prepares it again from its results.
 */
export function hasLapsed(audit: Pick<SignedAudit, 'finishedAt'>, now: number, epochEndsAt: number): boolean {
  return now >= overdueAt(audit, epochEndsAt) + LAPSE_SECONDS
}

interface ServiceAudits {
  kbf: Extract<SignedAudit, { kind: 'kbf' }>
  billing: Extract<SignedAudit, { kind: 'billing' }>
}
/** The kinds of audits that report on a seller's services, each to a contract of its own (`V2ReportSource`). */
export type ServiceAuditKind = keyof ServiceAudits
export type SignedServiceAudit<K extends ServiceAuditKind = ServiceAuditKind> = ServiceAudits[K]
export type ServiceAnswer = Extract<ConfirmAnswer, { serviceHash: string }>
export type ServiceTurn = Extract<ConfirmTurn, { serviceHash: string }>

/** The kind of audits a contract takes. */
export function auditKind({ label }: Pick<V2ReportSource, 'label'>): ServiceAuditKind {
  return label === 'billing' ? 'billing' : 'kbf'
}

/** A result's check bits, as its contract names them. */
export function flagsOf(row: { checks: number } | { faultFlags: number }): number {
  return 'checks' in row ? row.checks : row.faultFlags
}

/** What the channel says about the sellers' services this epoch, on every contract. */
export interface ChannelReports {
  /** Unix seconds. */
  now: number
  /** Signed audits not known to be on-chain. */
  audits: readonly SignedServiceAudit[]
  /** Confirmations that decided nothing, each with the auditor that gave it. */
  answers: ReadonlyArray<ServiceAnswer & { auditor: string }>
  /** Confirmations taken on, each with the auditor that did. */
  turns: ReadonlyArray<ServiceTurn & { auditor: string }>
  /** Evidence hash of each audit the channel ever showed this epoch, to when it was shared. */
  sharedAt: Readonly<Record<string, number>>
  /** Every auditor that posted this epoch to its newest post; empty while the channel does not work. */
  lastPostAt: ReadonlyMap<string, number>
}

/**
 * `source` with the channel's reports of its kind after the contract's. An audit that is on-chain counts once, from when it
 * was shared; one whose auditor has a newer report of the same seller on-chain no longer counts, nor does one that lapsed.
 */
export function withChannelReports(
  source: V2ReportSource, channel: ChannelReports, epoch: { epoch: bigint; startedAt: number; endsAt: number },
): V2ReportSource {
  const isOfKind = ({ kind }: { kind: ServiceAuditKind }) => kind === auditKind(source)
  const payouts = new Map<string, Promise<string>>()
  const payoutOf = (auditor: string): Promise<string> => {
    const payout = payouts.get(auditor) ?? source.payoutOf(auditor)
    payouts.set(auditor, payout)
    return payout
  }
  const epochStart = () => source.firstBlockAtOrAfter(epoch.startedAt, source.deploymentBlock ?? 0)

  const counted = channel.audits.filter((audit) => isOfKind(audit) && !hasLapsed(audit, channel.now, epoch.endsAt))
  const openReports = async () => openAudits(source, counted, await epochStart())

  const reportsOf = async (audit: SignedServiceAudit, required: number, masks: { observe: number; requiredByCheck: readonly number[] } | undefined): Promise<ReportEvent[]> => {
    const observed = masks?.observe
    // As the contract tells it: against the check that needs the fewest reports.
    const requiredOf = (flags: number) => Math.min(...masks!.requiredByCheck.filter((_, bit) => (flags & (1 << bit)) !== 0), required)
    const reporter = await payoutOf(audit.auditor)
    return Promise.all(audit.serviceResults.map(async (row, logIndex) => ({
      agentId: BigInt(row.agentId), serviceHash: row.serviceHash, modelHash: audit.modelHash, auditor: audit.auditor, reporter,
      verdict: row.verdict as VerifierVerdict, checkFlags: flagsOf(row) & ~(observed ?? 0), ...(observed === undefined ? {} : { observedFlags: flagsOf(row) & observed }),
      ...(row.raised ? { raised: row.raised } : {}),
      round: await source.reportRound(BigInt(row.agentId), row.serviceHash),
      ...(masks ? { requiredByCheck: masks.requiredByCheck } : {}),
      reports: 1, required: row.verdict !== VERIFIER_VERDICT.DIFF ? 1 : masks ? requiredOf(flagsOf(row) & ~masks.observe) : required,
      blockNumber: FIRST_CHANNEL_BLOCK + audit.finishedAt, logIndex, transactionHash: audit.evidenceHash,
    })))
  }
  const answerReports = async (onChain: readonly ReportEvent[]): Promise<ReportEvent[]> => {
    const reported = new Set(onChain.map(subjectKey))
    return Promise.all(channel.answers.filter((answer) => isOfKind(answer) && !reported.has(subjectKey(answer))).map(async (answer, logIndex) => ({
      agentId: BigInt(answer.agentId), serviceHash: answer.serviceHash, modelHash: answer.modelHash,
      auditor: answer.auditor, reporter: await payoutOf(answer.auditor),
      verdict: VERIFIER_VERDICT.UNDETERMINED, checkFlags: 0, ...(answer.checks ? { observedFlags: answer.checks } : {}),
      round: await source.reportRound(BigInt(answer.agentId), answer.serviceHash),
      reports: 1, required: 1,
      blockNumber: FIRST_CHANNEL_BLOCK + answer.answeredAt, logIndex, transactionHash: ZeroHash,
    })))
  }

  return {
    ...source,
    lastPostAt: channel.lastPostAt,
    turns: channel.turns.filter(isOfKind),
    provider: {
      getNetwork: () => source.provider.getNetwork(),
      getBlock: async (block) => (
        typeof block === 'number' && isChannelReport({ blockNumber: block }) ? { timestamp: block - FIRST_CHANNEL_BLOCK } : source.provider.getBlock(block)
      ),
    },
    async queryServiceAudits(fromBlock, toBlock = 'latest') {
      const events = await source.queryServiceAudits(fromBlock, toBlock)
      if (toBlock !== 'latest') return events
      const [models, open, required, masks] = await Promise.all([
        source.queryModelAudits({}, fromBlock), openReports(), source.requiredDiffReports(), source.checkMasks?.(),
      ])
      const shared = await Promise.all([answerReports(events), ...open.map((audit) => reportsOf(audit, required, masks))])
      return [
        ...withSharedTimes(events, models, channel.sharedAt),
        ...shared.flat().sort((left, right) => left.blockNumber - right.blockNumber),
      ]
    },
    async queryModelAudits(filter, fromBlock = 0, toBlock = 'latest') {
      const events = isChannelReport({ blockNumber: fromBlock }) ? [] : await source.queryModelAudits(filter, fromBlock, toBlock)
      if (toBlock !== 'latest') return events
      const open = (await openReports()).filter((audit) => (
        FIRST_CHANNEL_BLOCK + audit.finishedAt >= fromBlock
        && (!filter.model || normalized(filter.model) === normalized(audit.modelHash))
        && (!filter.auditor || getAddress(filter.auditor) === audit.auditor)
      ))
      return [...events, ...open.map((audit): ModelAuditedEvent => ({
        modelHash: audit.modelHash, auditor: audit.auditor, epoch: epoch.epoch, evidenceHash: audit.evidenceHash, evidenceUri: '',
        resultCount: audit.serviceResults.length,
        blockNumber: FIRST_CHANNEL_BLOCK + audit.finishedAt, logIndex: audit.serviceResults.length, transactionHash: audit.evidenceHash,
      }))]
    },
  }
}

/**
 * Those of `audits` still to be sent: not on-chain yet, without a newer report of their auditor there, and with results that
 * the contract's checks still allow. An audit signed before the owner changed a check is out everywhere, like a lapsed one.
 */
export async function openAudits<A extends SignedServiceAudit>(source: V2ReportSource, audits: readonly A[], epochStartBlock: number): Promise<A[]> {
  if (audits.length === 0) return []
  const [models, services, masks] = await Promise.all([
    source.queryModelAudits({}, epochStartBlock), source.queryServiceAudits(epochStartBlock), source.checkMasks?.(),
  ])
  const isAllowed = (row: SignedServiceAudit['serviceResults'][number]) => {
    if (!masks) return true
    const flags = flagsOf(row)
    const penalized = flags & ~masks.observe
    return row.verdict === VERIFIER_VERDICT.DIFF ? penalized !== 0 && (flags & ~masks.enabled) === 0 : penalized === 0
  }
  const onChain = new Set(models.map((event) => normalized(event.evidenceHash)))
  const open = await Promise.all(audits.map(async (audit) => (
    !onChain.has(normalized(audit.evidenceHash)) && audit.serviceResults.every(isAllowed) && !await isSuperseded(source, audit, services)
  )))
  return audits.filter((_, index) => open[index])
}

function subjectKey(event: { auditor: string; agentId: bigint | string; serviceHash: string; modelHash: string }): string {
  return `${getAddress(event.auditor)}:${event.agentId}:${normalized(event.serviceHash)}:${normalized(event.modelHash)}`
}

/** An older signed audit never counts, and is never sent, after a newer report of its auditor on one of its sellers. */
async function isSuperseded(source: V2ReportSource, audit: SignedServiceAudit, onChain: readonly ReportEvent[]): Promise<boolean> {
  const own = new Set(audit.serviceResults.map((row) => subjectKey({ ...row, auditor: audit.auditor, modelHash: audit.modelHash })))
  const blocks = new Set(onChain.filter((event) => own.has(subjectKey(event))).map((event) => event.blockNumber))
  for (const blockNumber of blocks) {
    const block = await source.provider.getBlock(blockNumber)
    if (!block) throw new Error(`block ${blockNumber} of an earlier report is unavailable`)
    if (block.timestamp >= audit.finishedAt) return true
  }
  return false
}

function withSharedTimes(events: readonly ReportEvent[], models: readonly ModelAuditedEvent[], sharedAt: ChannelReports['sharedAt']): ReportEvent[] {
  const key = (event: { transactionHash: string; auditor: string; modelHash: string }) => (
    `${normalized(event.transactionHash)}:${getAddress(event.auditor)}:${normalized(event.modelHash)}`
  )
  const times = new Map(models.flatMap((event) => {
    const time = sharedAt[normalized(event.evidenceHash)]
    return time === undefined ? [] : [[key(event), time] as const]
  }))
  return events.map((event) => {
    const reportedAt = times.get(key(event))
    return reportedAt === undefined ? event : { ...event, reportedAt }
  })
}
