import { getAddress } from 'ethers'
import { VERIFIER_VERDICT, type AuditorRolesSetEvent } from '@antseed/node/payments'
import type { V2ReportSource } from './run-chain.js'
import {
  epochReports, loadBlockTimestamps, loadEpochAuditEvents, pendingConfirmations, waitingReportAgents, waitingReportBlocks,
  type EpochReport, type PendingConfirmation, type ReportEvent,
} from './pending-confirmations.js'
import type { RevocationPoint } from './submission-delta.js'
import type { TestTimingConfig } from './test-timing.js'
import { latestOtherReports, otherOpinions, type OtherOpinion } from './third-opinion.js'
import { normalized } from './utils.js'

/** One audit contract's reports of an epoch, and which of them wait for a confirmation and from whom. */
export interface ModuleReports {
  events: ReportEvent[]
  /**
   * Opinion-bearing events after retiring waiting votes invalidated by role revocations or registry
   * swaps, dropping revoked waiting votes, and preserving settled verdicts still recorded on-chain.
   */
  opinionEvents?: ReportEvent[]
  reports: Map<string, EpochReport>
  /** Auditors that can confirm the contract's reports, and each one's payout address (`confirmationRoster`). */
  auditors: string[]
  payoutByAuditor: Map<string, string>
  /** Auditors that reported this epoch and can no longer act: their waiting votes do not count. */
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
 * round-reset point (either an `AuditorRolesSet` role removal that incremented `revocationNonce` or
 * an `AuditorRegistrySet` swap that incremented `_roundOffset`). On-chain, both resets advance
 * `currentReportRound` for every service so earlier unconfirmed votes can never reach quorum and
 * must not block a fresh audit in the new round. Verdicts that already reached quorum
 * (`reports >= required`) and all post-reset events are kept.
 */
export function retireWaitingReports(
  events: readonly ReportEvent[],
  resets: readonly RevocationPoint[],
): ReportEvent[] {
  if (resets.length === 0) return [...events]
  let latestReset = resets[0]!
  for (const reset of resets) {
    if (reset.blockNumber > latestReset.blockNumber
      || (reset.blockNumber === latestReset.blockNumber && reset.logIndex > latestReset.logIndex)) {
      latestReset = reset
    }
  }
  return events.filter((event) => {
    const beforeReset = event.blockNumber < latestReset.blockNumber
      || (event.blockNumber === latestReset.blockNumber && event.logIndex < latestReset.logIndex)
    return !beforeReset || event.reports >= event.required
  })
}

/**
 * Filters epoch report events down to those that still count as opinions for planning and submission:
 * - retires all waiting votes (`reports < required`) emitted before the latest revocation or registry swap;
 * - drops waiting votes from signers that cannot act under the current auditor registry (`revoked`);
 * - preserves settled verdicts (`reports >= required`) whose signer is absent/revoked under the current
 *   registry whenever that same-epoch verdict is still recorded on-chain (e.g. a SAME recorded before
 *   an auditor-registry swap), while dropping ones that were cleared or replaced on-chain.
 */
export async function resolveOpinionEvents(input: {
  events: readonly ReportEvent[]
  revoked: ReadonlySet<string>
  resets: readonly RevocationPoint[]
  epoch: bigint
  serviceStatusByHash: V2ReportSource['serviceStatusByHash']
}): Promise<ReportEvent[]> {
  const afterResets = retireWaitingReports(input.events, input.resets)
  if (input.revoked.size === 0) return afterResets
  const statusCache = new Map<string, Promise<Awaited<ReturnType<V2ReportSource['serviceStatusByHash']>>>>()
  const readStatus = (agentId: bigint, serviceHash: string) => {
    const key = `${agentId}:${normalized(serviceHash)}`
    let cached = statusCache.get(key)
    if (!cached) {
      cached = input.serviceStatusByHash(agentId, serviceHash)
      statusCache.set(key, cached)
    }
    return cached
  }
  const kept: ReportEvent[] = []
  for (const event of afterResets) {
    if (!input.revoked.has(getAddress(event.auditor))) {
      kept.push(event)
      continue
    }
    if (event.reports < event.required) continue
    if (event.verdict !== VERIFIER_VERDICT.SAME && event.verdict !== VERIFIER_VERDICT.DIFF) continue
    const status = await readStatus(event.agentId, event.serviceHash)
    if (
      status.epoch === input.epoch
      && normalized(status.modelHash) === normalized(event.modelHash)
      && status.verdict === event.verdict
    ) {
      kept.push(event)
    }
  }
  return kept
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

/** Loads both role-revocation nonce bumps and `AuditorRegistrySet` swaps since deployment or epoch start. */
export async function loadRoundResets(
  source: V2ReportSource,
  epochStartedAt: number,
): Promise<{ revocations: RevocationPoint[]; registrySwaps: RevocationPoint[] }> {
  if (!source.queryAuditorRolesSet && !source.queryAuditorRegistrySet) {
    return { revocations: [], registrySwaps: [] }
  }
  const fromDeployment = source.deploymentBlock !== undefined
  const fromBlock = fromDeployment
    ? source.deploymentBlock!
    : await source.firstBlockAtOrAfter(epochStartedAt, 0)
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

/**
 * Loads other auditors' active opinions for `verifier run`'s planner: retires waiting votes reset by
 * role revocations or registry swaps, preserves still-recorded same-epoch verdicts across swaps, and
 * counts each payout's latest report, as submit and the contract do. Of those, only `me`'s own key is left out, so a
 * seller judged by another key of this operator is not paid for twice.
 */
export async function loadPlannerOtherOpinions(input: {
  reader: V2ReportSource
  epoch: bigint
  epochStartedAt: number
  me: string
}): Promise<Map<string, Map<string, OtherOpinion>>> {
  const { reader, epoch, epochStartedAt, me } = input
  const [events, { revocations }] = await Promise.all([
    loadEpochAuditEvents({ reader, epochStartedAt, deploymentBlock: reader.deploymentBlock }),
    loadRoundResets(reader, epochStartedAt),
  ])
  const revoked = await reader.revokedAuditors(events.map((event) => event.auditor))
  const activeEvents = await resolveOpinionEvents({
    events,
    revoked,
    resets: revocations,
    epoch,
    serviceStatusByHash: (agentId, serviceHash) => reader.serviceStatusByHash(agentId, serviceHash),
  })
  const latest = [...latestOtherReports(activeEvents, null).values()].flatMap((byVoter) => [...byVoter.values()])
  return otherOpinions(latest.map(({ reporter: _payout, ...event }) => event), me)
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
  const [{ auditors, payoutByAuditor }, events, required, { revocations, registrySwaps }] = await Promise.all([
    source.confirmationRoster(),
    loadEpochAuditEvents({ reader: source, epochStartedAt: input.epochStartedAt, deploymentBlock: source.deploymentBlock }),
    source.requiredDiffReports(),
    loadRoundResets(source, input.epochStartedAt),
  ])
  const revoked = await source.revokedAuditors(events.map((event) => event.auditor))
  const opinionEvents = await resolveOpinionEvents({
    events,
    revoked,
    resets: revocations,
    epoch: BigInt(input.epoch),
    serviceStatusByHash: (agentId, serviceHash) => source.serviceStatusByHash(agentId, serviceHash),
  })
  const reports = epochReports(opinionEvents)
  const [blockTimestamps, agentOperators] = await Promise.all([
    loadBlockTimestamps({ getBlock: (block) => source.provider.getBlock(block) }, waitingReportBlocks(reports)),
    source.agentOperators(waitingReportAgents(reports)),
  ])
  const pending = pendingConfirmations({
    reports, epoch: input.epoch, blockTimestamps, now: input.now, auditor: input.auditor, auditors, payoutByAuditor, agentOperators,
    auditedModels: input.auditedModels, ...(input.models ? { models: input.models } : {}), timing: input.timing,
    lastPostAt: source.lastPostAt, turns: source.turns,
  })
  return { events, opinionEvents, reports, auditors, payoutByAuditor, revoked, revocations, registrySwaps, required, blockTimestamps, pending }
}
