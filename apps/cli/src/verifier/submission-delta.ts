import type { VerifierVerdict } from '@antseed/node/payments'
import { VERIFIER_VERDICT } from '@antseed/node/payments'
import { mapConcurrently } from './audit-concurrency.js'
import { ownLatestReports, reportKey, type OwnReport, type ReportEvent } from './pending-confirmations.js'
import { normalized } from './utils.js'

/**
 * Per candidate: true when this auditor already reported it (left out as on chain), 'superseded' when it is an older
 * audit than this auditor's own standing report with another verdict (left out, and said so), false to send.
 */
export type AlreadyOnChain = boolean | 'superseded'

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
}

/** A candidate with the check bits its row names on chain (KBF V2 `checks`, billing `faultFlags`). */
export interface DeltaCandidate extends SubmissionCandidate {
  flags: number
  /**
   * The row rests on public-data flags alone (`publicFlags`): the seller was not audited, or its tests' flags are held.
   * It never takes back a flag of this auditor's own tests.
   */
  publicOnly?: boolean
}

/** A service's recorded verdict, as both audit contracts store it (a billing FAULT as a DIFF). */
export interface RecordedStatus {
  modelHash: string
  verdict: VerifierVerdict
  /** The epoch the verdict is about; 0 when there is none. */
  epoch: bigint
  /** The check bits recorded with it: the confirmed ones and, for billing, the observed ones. */
  flags: number
  /** Unix seconds the verdict last changed (an owner clear is a change; the same verdict again is not). */
  updatedAt: number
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
 * round moves when its penalizing verdict changes, when the owner clears it or changes a check, and when any auditor
 * loses a role; reports of an earlier round stop counting. So:
 *
 * 1. No report of this auditor on the service and model this epoch: it is sent, unless the service already records this
 *    verdict and the audit is not newer than that record: it would only open another waiting report.
 * 2. The same report:
 *    - in the current round, it adds nothing;
 *    - the service's recorded verdict already is this one, for this model and epoch, with these bits: recording it moved
 *      the round, and the report again would wait there as a bogus 1 of 2;
 *    - the round moved but the recorded verdict did not since the report (a revocation, a check change, or other checks
 *      merged into a live DIFF): the report was dropped, not outvoted, so it is sent again to count in the new round;
 *    - the verdict changed since: sent only from a newer audit, or the old support would be carried over by hand.
 * 3. Another verdict or other bits than this auditor's own report: sent only from a newer audit, so an earlier run
 *    submitted by hand never replaces a newer verdict. Three reports may still change without one:
 *    - the same audit now says more than its report did: a public-data flag found since (`publicFlags`), or the tests'
 *      flags, held then, beside the public-data flag that went out alone;
 *    - the same audit, after a check change dropped its report, says what the checks now leave of it;
 *    - this auditor's report was a public-data flag with no audit behind it (no ledger gives it an audit time): any audit
 *      replaces it.
 */
export function alreadyOnChainFilter(input: {
  /** This epoch's service reports of the module, in block order. */
  events: readonly ReportEvent[]
  auditor: string
  epoch: bigint
  reader: SubmissionDeltaReader
  /** When the audit behind this auditor's own report finished (seconds), when a ledger knows it (`sentAuditTimes`). */
  reportedAuditTime?: (own: OwnReport, candidate: DeltaCandidate) => Promise<number | null>
  /** The verdicts whose recording again can move the round without changing the verdict (`RecordedStatus.updatedAt`). */
  roundMovers: readonly VerifierVerdict[]
  /** Check bits judged on public data, not on an audit's own material (billing's excessive price). */
  publicFlags?: number
}): (modelHash: string, candidates: readonly DeltaCandidate[]) => Promise<AlreadyOnChain[]> {
  const ownReports = ownLatestReports(input.events, input.auditor)
  const publicFlags = input.publicFlags ?? 0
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
      && (candidate.flags & ~status.flags) === 0
      // A DIFF (FAULT) about the epoch in grace merges into the next epoch's live one and takes its epoch.
      && (status.epoch === input.epoch || (candidate.verdict === VERIFIER_VERDICT.DIFF && status.epoch > input.epoch))
    )
    const own = ownReports.get(reportKey(candidate.agentId, candidate.serviceHash, modelHash))
    if (!own) {
      const status = await input.reader.recordedStatus(candidate.agentId, candidate.serviceHash)
      return recorded(status) && candidate.auditedAt <= status.updatedAt
    }
    const ledgerTime = await input.reportedAuditTime?.(own, candidate) ?? null
    const [round, status, finishedAt] = await Promise.all([
      input.reader.reportRound(candidate.agentId, candidate.serviceHash),
      input.reader.recordedStatus(candidate.agentId, candidate.serviceHash),
      ownReportFinishedAt(own, async () => ledgerTime, { blockTimestamp }),
    ])
    const newer = candidate.auditedAt > finishedAt
    // A DIFF whose checks the recorded DIFF does not have. Both contracts merge a newly confirmed check into a live DIFF
    // and move the round without touching `updatedAt`, while anything that clears a DIFF sets it: a DIFF that stands
    // since before the report never took these checks in, whether a merge of others or a revocation moved the round.
    const unrecordedChecks = own.verdict === VERIFIER_VERDICT.DIFF && candidate.verdict === VERIFIER_VERDICT.DIFF
      && status.verdict === VERIFIER_VERDICT.DIFF && (candidate.flags & ~status.flags) !== 0
    // Nothing recorded since the report: the round moved without a verdict, so the report was dropped, not outvoted.
    const dropped = async (): Promise<boolean> => own.round < round
      && status.updatedAt < await blockTimestamp(own.blockNumber)
      && (unrecordedChecks || !(status.epoch >= input.epoch && input.roundMovers.includes(status.verdict)))
    const ownFlags = own.flags ?? 0

    if (own.verdict === candidate.verdict && ownFlags === candidate.flags) {
      if (own.round >= round) return true
      if (recorded(status)) return !(newer && candidate.auditedAt > status.updatedAt)
      return await dropped() ? false : !newer
    }
    const ownPublicOnly = ownFlags !== 0 && (ownFlags & ~publicFlags) === 0
    if (candidate.publicOnly && (ownFlags & ~publicFlags) !== 0) return 'superseded'
    if (newer || (ownPublicOnly && ledgerTime === null && candidate.auditedAt > 0)) return false
    const added = candidate.flags & ~ownFlags
    const saysMore = (ownFlags & ~candidate.flags) === 0 && added !== 0 && ((added & ~publicFlags) === 0 || ownPublicOnly)
    const sameAudit = candidate.publicOnly === true || candidate.auditedAt === finishedAt
    return sameAudit && (saysMore || await dropped()) ? recorded(status) : 'superseded'
  })
}
