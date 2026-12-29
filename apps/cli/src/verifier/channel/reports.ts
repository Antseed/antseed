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

/** Hashes of the models with a signed audit that only the channel has, from its reports (`withChannelReports`). */
export function modelsInChannel(events: ReadonlyArray<Pick<ReportEvent, 'blockNumber' | 'transactionHash' | 'modelHash'>>): Set<string> {
  // An answer without a signed audit is on-chain nowhere, ever.
  return new Set(events.filter((event) => isChannelReport(event) && event.transactionHash !== ZeroHash).map(({ modelHash }) => normalized(modelHash)))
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

export type SignedKbfAudit = Extract<SignedAudit, { kind: 'kbf' }>
export type KbfAnswer = Extract<ConfirmAnswer, { serviceHash: string }> & { kind: 'kbf' }
export type KbfTurn = Extract<ConfirmTurn, { serviceHash: string }> & { kind: 'kbf' }

/** What the channel says about KBF this epoch. */
export interface ChannelReports {
  /** Unix seconds. */
  now: number
  /** Signed audits not known to be on-chain. */
  audits: readonly SignedKbfAudit[]
  /** Confirmations that decided nothing, each with the auditor that gave it. */
  answers: ReadonlyArray<KbfAnswer & { auditor: string }>
  /** Confirmations taken on, each with the auditor that did. */
  turns: ReadonlyArray<KbfTurn & { auditor: string }>
  /** Evidence hash of each audit the channel ever showed this epoch, to when it was shared. */
  sharedAt: Readonly<Record<string, number>>
  /** Every auditor that posted this epoch to its newest post; empty while the channel does not work. */
  lastPostAt: ReadonlyMap<string, number>
}

/**
 * `source` with the channel's reports after the contract's. An audit that is on-chain counts once, from when it was
 * shared; one whose auditor has a newer report of the same seller on-chain no longer counts, nor does one that lapsed.
 */
export function withChannelReports(
  source: V2ReportSource, channel: ChannelReports, epoch: { epoch: bigint; startedAt: number; endsAt: number },
): V2ReportSource {
  // No billing audit goes through the channel yet.
  if (source.label === 'billing') return source
  const payouts = new Map<string, Promise<string>>()
  const payoutOf = (auditor: string): Promise<string> => {
    const payout = payouts.get(auditor) ?? source.payoutOf(auditor)
    payouts.set(auditor, payout)
    return payout
  }
  const epochStart = () => source.firstBlockAtOrAfter(epoch.startedAt, source.deploymentBlock ?? 0)

  const counted = channel.audits.filter((audit) => !hasLapsed(audit, channel.now, epoch.endsAt))
  const openAudits = async () => openKbfAudits(source, counted, await epochStart())

  const reportsOf = async (audit: SignedKbfAudit, required: number): Promise<ReportEvent[]> => {
    const reporter = await payoutOf(audit.auditor)
    return Promise.all(audit.serviceResults.map(async (row, logIndex) => ({
      agentId: BigInt(row.agentId), serviceHash: row.serviceHash, modelHash: audit.modelHash, auditor: audit.auditor, reporter,
      verdict: row.verdict as VerifierVerdict, checkFlags: row.checks,
      round: await source.reportRound(BigInt(row.agentId), row.serviceHash),
      reports: 1, required: row.verdict === VERIFIER_VERDICT.DIFF ? required : 1,
      blockNumber: FIRST_CHANNEL_BLOCK + audit.finishedAt, logIndex, transactionHash: audit.evidenceHash,
    })))
  }
  const answerReports = async (onChain: readonly ReportEvent[]): Promise<ReportEvent[]> => {
    const reported = new Set(onChain.map(subjectKey))
    return Promise.all(channel.answers.filter((answer) => !reported.has(subjectKey(answer))).map(async (answer, logIndex) => ({
      agentId: BigInt(answer.agentId), serviceHash: answer.serviceHash, modelHash: answer.modelHash,
      auditor: answer.auditor, reporter: await payoutOf(answer.auditor),
      verdict: VERIFIER_VERDICT.UNDETERMINED, checkFlags: 0,
      round: await source.reportRound(BigInt(answer.agentId), answer.serviceHash),
      reports: 1, required: 1,
      blockNumber: FIRST_CHANNEL_BLOCK + answer.answeredAt, logIndex, transactionHash: ZeroHash,
    })))
  }

  return {
    ...source,
    lastPostAt: channel.lastPostAt,
    turns: channel.turns,
    provider: {
      getNetwork: () => source.provider.getNetwork(),
      getBlock: async (block) => (
        typeof block === 'number' && isChannelReport({ blockNumber: block }) ? { timestamp: block - FIRST_CHANNEL_BLOCK } : source.provider.getBlock(block)
      ),
    },
    async queryServiceAudits(fromBlock, toBlock = 'latest') {
      const events = await source.queryServiceAudits(fromBlock, toBlock)
      if (toBlock !== 'latest') return events
      const [models, open, required] = await Promise.all([source.queryModelAudits({}, fromBlock), openAudits(), source.requiredDiffReports()])
      const shared = await Promise.all([answerReports(events), ...open.map((audit) => reportsOf(audit, required))])
      return [
        ...withSharedTimes(events, models, channel.sharedAt),
        ...shared.flat().sort((left, right) => left.blockNumber - right.blockNumber),
      ]
    },
    async queryModelAudits(filter, fromBlock = 0, toBlock = 'latest') {
      const events = isChannelReport({ blockNumber: fromBlock }) ? [] : await source.queryModelAudits(filter, fromBlock, toBlock)
      if (toBlock !== 'latest') return events
      const open = (await openAudits()).filter((audit) => (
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

/** Those of `audits` still to be sent: not on-chain yet, and without a newer report of their auditor there. */
export async function openKbfAudits(source: V2ReportSource, audits: readonly SignedKbfAudit[], epochStartBlock: number): Promise<SignedKbfAudit[]> {
  if (audits.length === 0) return []
  const [models, services] = await Promise.all([source.queryModelAudits({}, epochStartBlock), source.queryServiceAudits(epochStartBlock)])
  const onChain = new Set(models.map((event) => normalized(event.evidenceHash)))
  const open = await Promise.all(audits.map(async (audit) => (
    !onChain.has(normalized(audit.evidenceHash)) && !await isSuperseded(source, audit, services)
  )))
  return audits.filter((_, index) => open[index])
}

function subjectKey(event: { auditor: string; agentId: bigint | string; serviceHash: string; modelHash: string }): string {
  return `${getAddress(event.auditor)}:${event.agentId}:${normalized(event.serviceHash)}:${normalized(event.modelHash)}`
}

/** An older signed audit never counts, and is never sent, after a newer report of its auditor on one of its sellers. */
async function isSuperseded(source: V2ReportSource, audit: SignedKbfAudit, onChain: readonly ReportEvent[]): Promise<boolean> {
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
