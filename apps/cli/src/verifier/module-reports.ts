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
  /** Log positions where `revocationNonce` increased or an auditor-registry swap bumped open report rounds. */
  revocations: RevocationPoint[]
  /** Log positions where `AuditorRegistrySet` swapped the module's auditor registry and reset unconfirmed rounds. */
  registrySwaps: RevocationPoint[]
  /** Reports a DIFF needs, per check. */
  required: number
  blockTimestamps: Map<number, number>
  /** Every waiting report; `dropSettledConfirmations` leaves out the settled ones. */
  pending: PendingConfirmation[]
}

/**
 * Drops unconfirmed waiting reports (`reports < required`) emitted strictly before the latest
 * `AuditorRegistrySet` swap. On-chain, swapping the auditor registry increments `_roundOffset` so
 * pre-swap unconfirmed votes can never reach quorum and must not block a fresh audit by the newly
 * assigned auditor (even when the prior reporter remains approved on the new registry). Pre-swap
 * verdicts that already reached quorum (`reports >= required`) and all post-swap events are kept.
 */
export function retirePreSwapWaitingReports(
  events: readonly ReportEvent[],
  registrySwaps: readonly RevocationPoint[],
): ReportEvent[] {
  if (registrySwaps.length === 0) return [...events]
  let latestSwap = registrySwaps[0]!
  for (const swap of registrySwaps) {
    if (swap.blockNumber > latestSwap.blockNumber
      || (swap.blockNumber === latestSwap.blockNumber && swap.logIndex > latestSwap.logIndex)) {
      latestSwap = swap
    }
  }
  return events.filter((event) => {
    const beforeSwap = event.blockNumber < latestSwap.blockNumber
      || (event.blockNumber === latestSwap.blockNumber && event.logIndex < latestSwap.logIndex)
    return !beforeSwap || event.reports >= event.required
  })
}

/**
 * Extracts log positions where `AuditorRolesSet` increased `revocationNonce` (a role removal).
 * When `fromDeployment` is true, events begin at nonce `0n` so every bump is exact; for a partial
 * window, callers pass the prior block's `revocationNonce` in `initialNonce` so even a partial role
 * removal (`roleMask !== 0`) on the first scanned log is detected. Without `initialNonce`, the first
 * log falls back to `roleMask === 0 && revocationNonce > 0n` and every subsequent bump is exact.
 */
export function extractRevocationPoints(
  events: readonly AuditorRolesSetEvent[],
  fromDeployment: boolean,
  initialNonce?: bigint | null,
): RevocationPoint[] {
  const ordered = [...events].sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex)
  const points: RevocationPoint[] = []
  let prevNonce: bigint | null = fromDeployment ? 0n : (initialNonce ?? null)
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
  const loadResets = async (): Promise<{ revocations: RevocationPoint[]; registrySwaps: RevocationPoint[] }> => {
    if (!source.queryAuditorRolesSet && !source.queryAuditorRegistrySet) {
      return { revocations: [], registrySwaps: [] }
    }
    const fromDeployment = source.deploymentBlock !== undefined
    const fromBlock = fromDeployment
      ? source.deploymentBlock!
      : await source.firstBlockAtOrAfter(input.epochStartedAt, 0)
    const [initialNonce, roleEvents, swapEvents] = await Promise.all([
      !fromDeployment && source.queryAuditorRolesSet
        ? (fromBlock <= 0
          ? Promise.resolve(0n)
          : source.revocationNonceAtBlock?.(fromBlock - 1).catch(() => null) ?? Promise.resolve(null))
        : Promise.resolve(null),
      source.queryAuditorRolesSet ? source.queryAuditorRolesSet(fromBlock, 'latest') : Promise.resolve([]),
      source.queryAuditorRegistrySet ? source.queryAuditorRegistrySet(fromBlock, 'latest') : Promise.resolve([]),
    ])
    const registrySwaps = swapEvents
      .map((event): RevocationPoint => ({ blockNumber: event.blockNumber, logIndex: event.logIndex }))
      .sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex)
    const revocations = [
      ...extractRevocationPoints(roleEvents, fromDeployment, initialNonce),
      ...registrySwaps,
    ].sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex)
    return { revocations, registrySwaps }
  }
  const [{ auditors, payoutByAuditor }, events, required, { revocations, registrySwaps }] = await Promise.all([
    source.confirmationRoster(),
    loadEpochAuditEvents({ reader: source, epochStartedAt: input.epochStartedAt, deploymentBlock: source.deploymentBlock }),
    source.requiredDiffReports(),
    loadResets(),
  ])
  const revoked = await source.revokedAuditors(events.map((event) => event.auditor))
  const activeEvents = retirePreSwapWaitingReports(events, registrySwaps)
  const reports = epochReports(activeEvents, { revoked })
  const blockTimestamps = await loadBlockTimestamps(
    { getBlock: (block) => source.provider.getBlock(block) }, waitingReportBlocks(reports),
  )
  const pending = pendingConfirmations({
    reports, epoch: input.epoch, blockTimestamps, now: input.now, auditor: input.auditor, auditors, payoutByAuditor,
    auditedModels: input.auditedModels, ...(input.models ? { models: input.models } : {}), timing: input.timing,
  })
  return { events, reports, auditors, payoutByAuditor, revoked, revocations, registrySwaps, required, blockTimestamps, pending }
}
