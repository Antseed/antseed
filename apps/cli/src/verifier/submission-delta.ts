import type { VerifierVerdict } from '@antseed/node/payments'
import { VERIFIER_VERDICT } from '@antseed/node/payments'
import { mapConcurrently } from './audit-concurrency.js'
import { isChannelReport } from './channel/reports.js'
import { ownLatestReports, reportKey, type OwnReport, type ReportEvent } from './pending-confirmations.js'
import { normalized } from './utils.js'

/**
 * Per candidate: true when this auditor already reported it (left out as on chain), 'in-channel' when only the auditor
 * channel has that report yet (left out: it is sent from there), 'superseded' when it is an older audit than this
 * auditor's own standing report with another verdict (left out, and said so), false to send.
 */
export type AlreadyOnChain = boolean | 'superseded' | 'in-channel'

/** Why an 'in-channel' result is left out. */
export const IN_CHANNEL_REASON = 'waits in the auditor channel: already shared with the other auditors, not on chain yet'

/**
 * When the audit behind this auditor's own report finished (seconds): its time in a ledger of this data dir
 * (`sentAuditTimes`), else the report's block time. The planner and submit both order a newer audit by this, so a
 * correction the planner counts as done is one submit sends. The block time gives up one case: an audit that finished
 * after the reported one but before its block, when no ledger here knows the report (it was sent from another data dir).
 */
export async function ownReportFinishedAt(
  own: OwnReport,
  fromLedger: (own: OwnReport) => Promise<number | null>,
  /** `blockTimestamp`: unix seconds of a block. */
  reader: { blockTimestamp(blockNumber: number): Promise<number> },
): Promise<number> {
  // Only a real time: an unknown one (0 or not a number) is no time, and the block time stands in.
  const time = await fromLedger(own)
  return typeof time === 'number' && Number.isFinite(time) && time > 0 ? time : reader.blockTimestamp(own.blockNumber)
}

/** One seller result `verifier submit` could send for a model. */
export interface SubmissionCandidate {
  agentId: bigint
  serviceHash: string
  verdict: VerifierVerdict
  /** Unix seconds the audit behind this result was made (its latest evidence file). */
  auditedAt: number
  /** Set by `verifier run` on a result that answers a DIFF waiting for this auditor's confirmation. */
  confirmsDiff?: boolean
  /** A DIFF that its contract records with this report alone (a tokenizer FAULT): no other auditor's report holds it back. */
  provenAlone?: boolean
}

/** A candidate with the check bits its row names on chain (KBF V2 `checks`, billing `faultFlags`). */
export interface DeltaCandidate extends SubmissionCandidate {
  flags: number
}

/** A service's recorded verdict, as the audit contract stores it. */
export interface RecordedStatus {
  modelHash: string
  verdict: VerifierVerdict
  /** The epoch the verdict is about; 0 when there is none. */
  epoch: bigint
  /** The check bits confirmed with a DIFF, and a billing verdict's observed bits. */
  flags: number
  /** Unix seconds the verdict last changed (an owner clear is a change; the same verdict again is not). */
  updatedAt: number
}

/** Log position where an auditor role revocation bumped `revocationNonce` and rotated open rounds. */
export interface RevocationPoint {
  blockNumber: number
  logIndex: number
}

/** The on-chain reads the filter makes; only for results the contract may already hold. */
export interface SubmissionDeltaReader {
  reportRound(agentId: bigint, serviceHash: string): Promise<number>
  recordedStatus(agentId: bigint, serviceHash: string): Promise<RecordedStatus>
  /** Unix seconds of a block. */
  blockTimestamp(blockNumber: number): Promise<number>
}

const READ_CONCURRENCY = 8

/**
 * Which of a model's results this auditor already has on chain, so `verifier submit` leaves them out: one flag per
 * candidate, in order. A result is the same report when its verdict and check bits are the same. A service's report
 * round moves when its recorded DIFF changes, when a SAME replaces an UNDETERMINED, when the owner clears it, and when any auditor loses a
 * role; reports of an earlier round stop counting. A report is this auditor's when it counts for its payout address
 * (`ReportEvent.reporter`), also when another of the operator's keys sent it. So:
 *
 * 1. No report of this auditor on the service and model this epoch: it is sent, unless the service already records this
 *    verdict and the audit is not newer than that record: it would only open another waiting report.
 * 2. The same report:
 *    - in the current round, it adds nothing;
 *    - the service's recorded verdict already is this one, for this model and epoch, with these bits: recording it moved
 *      the round, and the report again would wait there as a bogus 1 of 2;
 *    - the round moved but the recorded verdict did not since the report (a revocation, or other checks merged into a
 *      live DIFF): the report was dropped, not outvoted, so it is sent again to count in the new round;
 *    - the verdict changed since: sent only from a newer audit, or the old support would be carried over by hand.
 * 3. Another verdict or other bits than this auditor's own report: sent only from a newer audit, so an earlier run
 *    submitted by hand never replaces a newer verdict. One report may still change without one: the same audit, after its
 *    report was dropped, may say something else.
 */
export function alreadyOnChainFilter(input: {
  /** This epoch's service reports of the module, in block order. */
  events: readonly ReportEvent[]
  /** The payout address this auditor's reports count for. */
  auditor: string
  epoch: bigint
  reader: SubmissionDeltaReader
  /** Log positions where a role removal bumped `revocationNonce`, rotating every open round. */
  revocations?: readonly RevocationPoint[]
  /** When the audit behind this auditor's own report finished (seconds), when a ledger knows it (`sentAuditTimes`). */
  reportedAuditTime?: (own: OwnReport, candidate: DeltaCandidate) => Promise<number | null>
}): (modelHash: string, candidates: readonly DeltaCandidate[]) => Promise<AlreadyOnChain[]> {
  const ownReports = ownLatestReports(input.events, input.auditor)
  const revocations = input.revocations ?? []
  const revokedAfter = (own: OwnReport): boolean => revocations.some((entry) => (
    entry.blockNumber > own.blockNumber || (entry.blockNumber === own.blockNumber && entry.logIndex > own.logIndex)
  ))
  const timestamps = new Map<number, Promise<number>>()
  const blockTimestamp = (blockNumber: number): Promise<number> => {
    let timestamp = timestamps.get(blockNumber)
    if (!timestamp) {
      timestamp = input.reader.blockTimestamp(blockNumber)
      timestamps.set(blockNumber, timestamp)
      timestamp.catch(() => timestamps.delete(blockNumber))
    }
    return timestamp
  }
  return (modelHash, candidates) => mapConcurrently(candidates, READ_CONCURRENCY, async (candidate): Promise<AlreadyOnChain> => {
    const recorded = (status: RecordedStatus): boolean => (
      normalized(status.modelHash) === normalized(modelHash) && status.verdict === candidate.verdict
      && (candidate.flags & ~status.flags) === 0 && status.epoch === input.epoch
    )
    const own = ownReports.get(reportKey(candidate.agentId, candidate.serviceHash, modelHash))
    if (!own) {
      const status = await input.reader.recordedStatus(candidate.agentId, candidate.serviceHash)
      return recorded(status) && candidate.auditedAt <= status.updatedAt
    }
    const [round, status, finishedAt] = await Promise.all([
      input.reader.reportRound(candidate.agentId, candidate.serviceHash),
      input.reader.recordedStatus(candidate.agentId, candidate.serviceHash),
      ownReportFinishedAt(own, async (report) => await input.reportedAuditTime?.(report, candidate) ?? null, { blockTimestamp }),
    ])
    const newer = candidate.auditedAt > finishedAt
    // A DIFF whose checks the recorded DIFF does not have. The contract merges a newly confirmed check into a live DIFF
    // and moves the round without touching `updatedAt`, while anything that clears a DIFF sets it: a DIFF that stands
    // since before the report never took these checks in, whether a merge of others or a revocation moved the round.
    const unrecordedChecks = own.verdict === VERIFIER_VERDICT.DIFF && candidate.verdict === VERIFIER_VERDICT.DIFF
      && status.verdict === VERIFIER_VERDICT.DIFF && (candidate.flags & ~status.flags) !== 0
    // Nothing recorded since the report: the round moved without a verdict, so the report was dropped, not outvoted.
    // A confirmed role revocation after `own` also proves the round moved without a new verdict even if an earlier
    // same-epoch DIFF still sits in storage: recording a DIFF again can move the round without setting `updatedAt`.
    // An UNDETERMINED recorded after a DIFF leaves that DIFF waiting, so its `updatedAt` says nothing about the report.
    const outlastsUndetermined = own.verdict === VERIFIER_VERDICT.DIFF && status.verdict === VERIFIER_VERDICT.UNDETERMINED
      && status.epoch >= input.epoch && normalized(status.modelHash) === normalized(modelHash) && revokedAfter(own)
      && !input.events.some((event) => (
        event.verdict === VERIFIER_VERDICT.SAME && reportKey(event.agentId, event.serviceHash, event.modelHash) === reportKey(candidate.agentId, candidate.serviceHash, modelHash)
        && (event.blockNumber > own.blockNumber || (event.blockNumber === own.blockNumber && event.logIndex > own.logIndex))
      ))
    const dropped = async (): Promise<boolean> => own.round < round
      && (outlastsUndetermined || status.updatedAt < await blockTimestamp(own.blockNumber)
      && (unrecordedChecks || revokedAfter(own) || !(status.epoch >= input.epoch && status.verdict === VERIFIER_VERDICT.DIFF)))

    if (own.verdict === candidate.verdict && (own.flags ?? 0) === candidate.flags) {
      const reported = isChannelReport(own) ? 'in-channel' : true
      if (own.round >= round) return reported
      if (recorded(status)) return !(newer && candidate.auditedAt > status.updatedAt)
      return newer || await dropped() ? false : reported
    }
    if (newer) return false
    return candidate.auditedAt === finishedAt && await dropped() ? recorded(status) : 'superseded'
  })
}
