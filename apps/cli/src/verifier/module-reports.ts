import type { AuditorRolesSetEvent } from '@antseed/node/payments'
import type { V2ReportSource } from './run-chain.js'
import {
  epochReports, loadBlockTimestamps, loadEpochAuditEvents, pendingConfirmations, waitingReportBlocks,
  type EpochReport, type PendingConfirmation, type ReportEvent,
} from './pending-confirmations.js'
import type { RevocationPoint } from './submission-delta.js'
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
  /** Log positions where `revocationNonce` increased (a role removal moved every open report round). */
  revocations: RevocationPoint[]
  /** Reports a DIFF needs, per check. */
  required: number
  blockTimestamps: Map<number, number>
  /** Every waiting report; `dropSettledConfirmations` leaves out the settled ones. */
  pending: PendingConfirmation[]
}

/**
 * Extracts log positions where `AuditorRolesSet` increased `revocationNonce` (a role removal).
 * When `fromDeployment` is true, events begin at nonce `0n` so every bump is exact; otherwise the
 * first event of a partial window is treated as a revocation if its `roleMask === 0`, and every
 * subsequent increase `event.revocationNonce > prevNonce` is exact.
 */
export function extractRevocationPoints(
  events: readonly AuditorRolesSetEvent[],
  fromDeployment: boolean,
): RevocationPoint[] {
  const ordered = [...events].sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex)
  const points: RevocationPoint[] = []
  let prevNonce: bigint | null = fromDeployment ? 0n : null
  for (const event of ordered) {
    const bumped = prevNonce !== null
      ? event.revocationNonce > prevNonce
      : event.roleMask === 0 && event.revocationNonce > 0n
    if (bumped) points.push({ blockNumber: event.blockNumber, logIndex: event.logIndex })
    prevNonce = event.revocationNonce
  }
  return points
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
  const loadRevocations = async (): Promise<RevocationPoint[]> => {
    if (!source.queryAuditorRolesSet) return []
    const fromDeployment = source.deploymentBlock !== undefined
    const fromBlock = fromDeployment
      ? source.deploymentBlock!
      : await source.firstBlockAtOrAfter(input.epochStartedAt, 0)
    const roleEvents = await source.queryAuditorRolesSet(fromBlock, 'latest')
    return extractRevocationPoints(roleEvents, fromDeployment)
  }
  const [{ auditors, payoutByAuditor }, events, required, revocations] = await Promise.all([
    source.confirmationRoster(),
    loadEpochAuditEvents({ reader: source, epochStartedAt: input.epochStartedAt, deploymentBlock: source.deploymentBlock }),
    source.requiredDiffReports(),
    loadRevocations(),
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
  return { events, reports, auditors, payoutByAuditor, revoked, revocations, required, blockTimestamps, pending }
}
