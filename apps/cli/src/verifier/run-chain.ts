import { getAddress } from 'ethers'
import {
  AUDITOR_ROLE,
  VERIFIER_VERDICT,
  type AuditorRegistrySetEvent,
  type AuditorRolesSetEvent,
  type ModelAuditedEvent,
  type VerificationV2Suite,
  type VerifierVerdict,
} from '@antseed/node/payments'
import { eventCachePath, sharedEventCache } from './event-cache.js'
import { agentOperators, type AgentOperator } from './own-agents.js'
import type { ReportEvent, TakenTurn } from './pending-confirmations.js'
import { asServiceAudited } from './publish/v2-common.js'
import type { RecordedStatus } from './submission-delta.js'

/** Distinct checksummed addresses in ascending order: the model rotation's roster order. */
export function sortRoster(roster: readonly string[]): string[] {
  const unique = [...new Set(roster.map((address) => getAddress(address)))]
  return unique.sort((a, b) => (a.toLowerCase() < b.toLowerCase() ? -1 : a.toLowerCase() > b.toLowerCase() ? 1 : 0))
}

/**
 * What `verifier run` and `verifier submit` read from the V2 contracts, in the shape their readers take
 * (`pending-confirmations.ts`, `audit-handover.ts`, `same-check.ts`, `diff-hold.ts`).
 *
 * The auditor registry applies a role change at once and in every epoch: a removed auditor is no longer listed, so it is
 * found among the keys that reported this epoch (`v2RevokedAuditors`). Payout addresses are kept per epoch.
 */

/** One V2 audit contract's reports, as the run's readers take them. */
export interface V2ReportSource {
  label: 'KBF V2'
  contractAddress: string
  deploymentBlock: number | undefined
  provider: {
    getBlock(block: number | 'latest'): Promise<{ timestamp: number } | null>
    getNetwork(): Promise<{ chainId: bigint }>
  }
  firstBlockAtOrAfter(timestamp: number, floor?: number): Promise<number>
  queryServiceAudits(fromBlock?: number, toBlock?: number | 'latest'): Promise<ReportEvent[]>
  queryModelAudits(filter: { model?: string | null; auditor?: string | null }, fromBlock?: number, toBlock?: number | 'latest'): Promise<ModelAuditedEvent[]>
  /** Optional `AuditorRolesSet` logs for distinguishing role revocations from verdict changes. */
  queryAuditorRolesSet?(fromBlock?: number, toBlock?: number | 'latest'): Promise<AuditorRolesSetEvent[]>
  /** Optional `AuditorRegistrySet` logs on the module: every swap bumps `_roundOffset` and resets open rounds. */
  queryAuditorRegistrySet?(fromBlock?: number, toBlock?: number | 'latest'): Promise<AuditorRegistrySetEvent[]>
  /** Optional historical `revocationNonce()` at `blockNumber` to seed partial `AuditorRolesSet` scans. */
  revocationNonceAtBlock?(blockNumber: number): Promise<bigint | null>
  reportRound(agentId: bigint, serviceHash: string): Promise<number>
  /** The stored verdict, the epoch and model it was recorded for, and the check bits recorded with a DIFF. */
  serviceStatusByHash(agentId: bigint, serviceHash: string): Promise<{
    verdict: VerifierVerdict; epoch: bigint; flags: number; modelHash: string
  }>
  /** The whole stored verdict, for what this auditor already has on chain (`submission-delta.ts`). */
  recordedStatus(agentId: bigint, serviceHash: string): Promise<RecordedStatus>
  /** Reports a DIFF needs, per check. */
  requiredDiffReports(): Promise<number>
  /** Auditors that can confirm this contract's reports now, and each one's payout address at the epoch. */
  confirmationRoster(): Promise<{ auditors: string[]; payoutByAuditor: Map<string, string> }>
  /** Who `auditor`'s reports of the epoch count for. */
  payoutOf(auditor: string): Promise<string>
  /** Who runs each seller agent at the epoch, so no auditor is asked about its own; an agent with no readable owner is left out. */
  agentOperators(agentIds: readonly bigint[]): Promise<Map<bigint, AgentOperator>>
  /** Those of `auditors` that can no longer act: their reports no longer count. */
  revokedAuditors(auditors: readonly string[]): Promise<Set<string>>
  /** Every auditor that posted in the auditor channel this epoch to its newest post (`withChannelReports`). */
  lastPostAt?: ReadonlyMap<string, number>
  /** The confirmations auditors took on in the auditor channel (`withChannelReports`). */
  turns?: readonly TakenTurn[]
}

async function firstBlock(suite: VerificationV2Suite, timestamp: number, floor = 0): Promise<number> {
  const first = await suite.firstBlockAtOrAfter(BigInt(timestamp), floor)
  // No block at or after it yet: nothing was reported since, so the scan starts past the head.
  return first === null ? Number(await suite.registry.latestBlockNumber()) + 1 : Number(first)
}

/** Each auditor's payout address at `epoch`, by checksummed auditor address. */
export async function v2Payouts(suite: Pick<VerificationV2Suite, 'auditorRegistry'>, epoch: bigint, auditors: readonly string[]): Promise<Map<string, string>> {
  return new Map(await Promise.all(auditors.map(async (auditor) => [getAddress(auditor), await suite.auditorRegistry.payoutOfAt(auditor, epoch)] as const)))
}

/**
 * The KBF V2 contract's reports of `epoch`, backed by an incremental event cache (on disk under
 * `dataDir` when provided, or in-memory for the lifetime of this source) so refreshes only re-read
 * new blocks and the reorg tail instead of rescanning the entire epoch.
 */
export function v2ReportSource(suite: VerificationV2Suite, epoch: bigint, options?: { dataDir?: string | null }): V2ReportSource {
  const contractAddress = suite.addresses.kbfAuditsV2
  const hasRolesQuery = typeof suite.auditorRegistry.queryAuditorRolesSet === 'function'
  const hasRegistrySwapsQuery = typeof suite.kbf.queryAuditorRegistrySet === 'function'
  const hasNonceAtBlock = typeof suite.auditorRegistry.revocationNonceAtBlock === 'function'
  const cache = sharedEventCache(
    {
      contractAddress,
      ...(suite.auditorRegistry.contractAddress ? { auditorRegistryAddress: suite.auditorRegistry.contractAddress } : {}),
      deploymentBlock: suite.kbf.deploymentBlock,
      provider: suite.provider,
      queryServiceAudits: async (fromBlock, toBlock) => (await suite.kbf.queryServiceAudits({}, fromBlock, toBlock)).map(asServiceAudited),
      queryModelAudits: (filter, fromBlock, toBlock) => suite.kbf.queryModelAudits({
        ...(filter.model ? { modelHash: filter.model } : {}),
        ...(filter.auditor ? { auditor: filter.auditor } : {}),
      }, fromBlock, toBlock),
      ...(hasRolesQuery
        ? { queryAuditorRolesSet: (fromBlock?: number, toBlock?: number | 'latest') => suite.auditorRegistry.queryAuditorRolesSet(fromBlock, toBlock) }
        : {}),
      ...(hasRegistrySwapsQuery
        ? { queryAuditorRegistrySet: (fromBlock?: number, toBlock?: number | 'latest') => suite.kbf.queryAuditorRegistrySet(fromBlock, toBlock) }
        : {}),
      firstBlockAtOrAfter: (timestamp, floor) => firstBlock(suite, timestamp, floor),
      latestBlockNumber: async () => Number(await suite.registry.latestBlockNumber()),
    },
    options?.dataDir ? eventCachePath(options.dataDir, contractAddress) : null,
  )
  const statusOf = async (agentId: bigint, serviceHash: string): Promise<RecordedStatus> => {
    const status = await suite.kbf.serviceStatus(agentId, serviceHash)
    return {
      modelHash: status.modelHash,
      verdict: status.verdict,
      epoch: status.epoch,
      flags: status.diffChecks,
      updatedAt: Number(status.updatedAt),
    }
  }
  return {
    label: 'KBF V2',
    contractAddress,
    deploymentBlock: suite.kbf.deploymentBlock,
    provider: suite.provider,
    firstBlockAtOrAfter: (timestamp, floor) => cache.firstBlockAtOrAfter(timestamp, floor),
    queryServiceAudits: (fromBlock, toBlock) => cache.serviceAudits(fromBlock, toBlock),
    queryModelAudits: (filter, fromBlock, toBlock) => cache.modelAudits(filter, fromBlock, toBlock),
    ...(hasRolesQuery
      ? { queryAuditorRolesSet: (fromBlock?: number, toBlock?: number | 'latest') => cache.auditorRolesSet(fromBlock, toBlock) }
      : {}),
    ...(hasRegistrySwapsQuery
      ? { queryAuditorRegistrySet: (fromBlock?: number, toBlock?: number | 'latest') => cache.auditorRegistrySet(fromBlock, toBlock) }
      : {}),
    ...(hasNonceAtBlock
      ? {
          revocationNonceAtBlock: async (blockNumber: number) => {
            try { return await suite.auditorRegistry.revocationNonceAtBlock(blockNumber) } catch { return null }
          },
        }
      : {}),
    reportRound: async (agentId, serviceHash) => Number(await suite.kbf.reportRound(agentId, serviceHash)),
    serviceStatusByHash: async (agentId, serviceHash) => {
      const { verdict, epoch, flags, modelHash } = await statusOf(agentId, serviceHash)
      return { verdict, epoch, flags, modelHash }
    },
    recordedStatus: statusOf,
    requiredDiffReports: () => suite.kbf.requiredReports(VERIFIER_VERDICT.DIFF),
    confirmationRoster: async () => {
      const auditors = await v2Roster(suite, epoch)
      return { auditors, payoutByAuditor: await v2Payouts(suite, epoch, auditors) }
    },
    payoutOf: (auditor) => suite.auditorRegistry.payoutOfAt(auditor, epoch),
    agentOperators: (agentIds) => agentOperators(suite, epoch, agentIds),
    revokedAuditors: (auditors) => v2RevokedAuditors(suite, epoch, auditors),
  }
}

/** The auditors that hold ROLE_KBF, sorted: the model rotation's roster. */
export async function v2Roster(suite: Pick<VerificationV2Suite, 'auditorRegistry'>, epoch: bigint): Promise<string[]> {
  return sortRoster(await suite.auditorRegistry.auditorsAt(epoch, AUDITOR_ROLE.KBF))
}

/** Those of `auditors` (the keys that reported this epoch) that no longer hold ROLE_KBF: no work is given to them. */
export async function v2RevokedAuditors(suite: Pick<VerificationV2Suite, 'auditorRegistry'>, epoch: bigint, auditors: readonly string[]): Promise<Set<string>> {
  const keys = sortRoster(auditors)
  const active = await Promise.all(keys.map((auditor) => suite.auditorRegistry.canActAt(auditor, epoch, AUDITOR_ROLE.KBF)))
  return new Set(keys.filter((_, index) => !active[index]))
}

/** Whether `auditor` can still act this epoch: `verifier run`'s approval gate. */
export async function v2CanAct(
  suite: Pick<VerificationV2Suite, 'auditorRegistry'> & Partial<Pick<VerificationV2Suite, 'refreshAuditorRegistry'>>,
  auditor: string,
  epoch: bigint,
): Promise<boolean> {
  await suite.refreshAuditorRegistry?.()
  return suite.auditorRegistry.canActAt(auditor, epoch, AUDITOR_ROLE.KBF)
}
