import type { V2ReportSource } from './run-chain.js'
import {
  epochReports, loadBlockTimestamps, loadEpochAuditEvents, pendingConfirmations, waitingReportBlocks,
  type EpochReport, type PendingConfirmation, type ReportEvent,
} from './pending-confirmations.js'
import type { TestTimingConfig } from './test-timing.js'

/** One audit contract's reports of an epoch, and which of them wait for a confirmation and from whom. */
export interface ModuleReports {
  events: ReportEvent[]
  reports: Map<string, EpochReport>
  /** Auditors that can confirm the contract's reports, and each one's payout address (`confirmationRoster`). */
  auditors: string[]
  payoutByAuditor: Map<string, string>
  /** Auditors that reported this epoch and can no longer act: their reports do not count. */
  revoked: Set<string>
  /** Reports a DIFF needs, per check. */
  required: number
  blockTimestamps: Map<number, number>
  /** Every waiting report; `dropSettledConfirmations` leaves out the settled ones. */
  pending: PendingConfirmation[]
}

/** Reads one audit contract's reports of `epoch`, as `verifier run` plans its confirmations and `verifier submit` sends them. */
export async function readModuleReports(source: V2ReportSource, input: {
  epoch: string | number | bigint
  /** Unix seconds. */
  epochStartedAt: number
  now: number
  auditor: string
  auditedModels: readonly string[]
  /** Models whose reports are considered; default `auditedModels`. */
  models?: readonly string[]
  timing?: TestTimingConfig | null
}): Promise<ModuleReports> {
  const [{ auditors, payoutByAuditor }, events, required] = await Promise.all([
    source.confirmationRoster(),
    loadEpochAuditEvents({ reader: source, epochStartedAt: input.epochStartedAt, deploymentBlock: source.deploymentBlock }),
    source.requiredDiffReports(),
  ])
  const revoked = await source.revokedAuditors(events.map((event) => event.auditor))
  const reports = epochReports(events, { revoked })
  const blockTimestamps = await loadBlockTimestamps(
    { getBlock: (block) => source.provider.getBlock(block) }, waitingReportBlocks(reports),
  )
  const pending = pendingConfirmations({
    reports, epoch: input.epoch, blockTimestamps, now: input.now, auditor: input.auditor, auditors, payoutByAuditor,
    auditedModels: input.auditedModels, ...(input.models ? { models: input.models } : {}), timing: input.timing,
  })
  return { events, reports, auditors, payoutByAuditor, revoked, required, blockTimestamps, pending }
}
