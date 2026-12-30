import { getAddress } from 'ethers'
import {
  AUDITOR_ROLE,
  VERIFIER_VERDICT,
  billingCheckMode,
  type AuditorRegistrySetEvent,
  type AuditorRolesSetEvent,
  type ModelAuditedEvent,
  type VerificationV2Suite,
  type VerifierVerdict,
} from '@antseed/node/payments'
import { eventCachePath, sharedEventCache, type RawV2EventSource } from './event-cache.js'
import type { AuditCheckId } from './audit-checks.js'
import { agentOperators, type AgentOperator } from './own-agents.js'
import type { ReportEvent, TakenTurn } from './pending-confirmations.js'
import { billingCheckFlags, modelCheckFlag, raisedBillingFlags } from './publish/projection.js'
import { asServiceAudited, asServiceBillingAudited, billingReportEvent } from './publish/v2-common.js'
import type { RecordedStatus } from './submission-delta.js'
import { asError, normalized } from './utils.js'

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
  label: 'KBF V2' | 'billing'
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
  /** Reports a DIFF needs, per check; for a billing FAULT the most any check with a penalty needs. */
  requiredDiffReports(): Promise<number>
  /**
   * The check bits the contract takes now, those of them without a penalty, and the reports each bit needs; absent where
   * every check has a penalty and needs `requiredDiffReports`.
   */
  checkMasks?(): Promise<{ enabled: number; observe: number; requiredByCheck: readonly number[] }>
  /** The contract's check bits a test's flag can stand for, 0 for a test it has none for (`PublishedFlagReader`). */
  checkFlags(check: AuditCheckId): number
  /** The bits a flagged test of published evidence really raised: `checkFlags` where a test stands for one bit (`PublishedFlagReader`). */
  raisedFlags(check: AuditCheckId, billingFindings: readonly string[]): number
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

/**
 * The first block of `epoch` as the boundaries contract recorded it, else as `search` finds it. A boundary that cannot be
 * read is searched like one that was never recorded.
 */
async function epochFirstBlock(suite: VerificationV2Suite, epoch: bigint, search: () => Promise<number>): Promise<number> {
  const recorded = suite.boundaries ? await suite.boundaries.epochStartBlock(epoch).catch(() => 0n) : 0n
  return recorded > 0n ? Number(recorded) : search()
}

/** Each auditor's payout address at `epoch`, by checksummed auditor address. */
export async function v2Payouts(suite: Pick<VerificationV2Suite, 'auditorRegistry'>, epoch: bigint, auditors: readonly string[]): Promise<Map<string, string>> {
  return new Map(await Promise.all(auditors.map(async (auditor) => [getAddress(auditor), await suite.auditorRegistry.payoutOfAt(auditor, epoch)] as const)))
}

/** What both audit contracts' clients answer alike: their reports read through one event cache per contract. */
function cachedReports(
  suite: VerificationV2Suite,
  epoch: bigint,
  contractAddress: string,
  module: Pick<VerificationV2Suite['kbf'], 'deploymentBlock' | 'queryAuditorRegistrySet'>,
  raw: Pick<RawV2EventSource, 'queryServiceAudits' | 'queryModelAudits'>,
  dataDir: string | null | undefined,
) {
  const { deploymentBlock } = module
  const hasRolesQuery = typeof suite.auditorRegistry.queryAuditorRolesSet === 'function'
  const hasRegistrySwapsQuery = typeof module.queryAuditorRegistrySet === 'function'
  const hasNonceAtBlock = typeof suite.auditorRegistry.revocationNonceAtBlock === 'function'
  // Nothing of `epoch` may go in here: later epochs of a long-running process read through the same cache.
  const cache = sharedEventCache(
    {
      contractAddress,
      ...(suite.auditorRegistry.contractAddress ? { auditorRegistryAddress: suite.auditorRegistry.contractAddress } : {}),
      deploymentBlock,
      provider: suite.provider,
      ...raw,
      ...(hasRolesQuery
        ? { queryAuditorRolesSet: (fromBlock?: number, toBlock?: number | 'latest') => suite.auditorRegistry.queryAuditorRolesSet(fromBlock, toBlock) }
        : {}),
      ...(hasRegistrySwapsQuery
        ? { queryAuditorRegistrySet: (fromBlock?: number, toBlock?: number | 'latest') => module.queryAuditorRegistrySet(fromBlock, toBlock) }
        : {}),
      firstBlockAtOrAfter: (timestamp, floor) => firstBlock(suite, timestamp, floor),
      latestBlockNumber: async () => Number(await suite.registry.latestBlockNumber()),
    },
    dataDir ? eventCachePath(dataDir, contractAddress) : null,
  )
  return {
    cache,
    reads: {
      contractAddress,
      deploymentBlock,
      provider: suite.provider,
      firstBlockAtOrAfter: (timestamp: number, floor?: number) => epochFirstBlock(suite, epoch, () => cache.firstBlockAtOrAfter(timestamp, floor)),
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
      payoutOf: (auditor: string) => suite.auditorRegistry.payoutOfAt(auditor, epoch),
      agentOperators: (agentIds: readonly bigint[]) => agentOperators(suite, epoch, agentIds),
    },
  }
}

/**
 * The KBF V2 contract's reports of `epoch`, backed by an incremental event cache (on disk under
 * `dataDir` when provided, or in-memory for the lifetime of this source) so refreshes only re-read
 * new blocks and the reorg tail instead of rescanning the entire epoch.
 */
export function v2ReportSource(suite: VerificationV2Suite, epoch: bigint, options?: { dataDir?: string | null }): V2ReportSource {
  const { cache, reads } = cachedReports(suite, epoch, suite.addresses.kbfAuditsV2, suite.kbf, {
    queryServiceAudits: async (fromBlock, toBlock) => (await suite.kbf.queryServiceAudits({}, fromBlock, toBlock)).map(asServiceAudited),
    queryModelAudits: (filter, fromBlock, toBlock) => suite.kbf.queryModelAudits({
      ...(filter.model ? { modelHash: filter.model } : {}),
      ...(filter.auditor ? { auditor: filter.auditor } : {}),
    }, fromBlock, toBlock),
  }, options?.dataDir)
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
    ...reads,
    queryServiceAudits: (fromBlock, toBlock) => cache.serviceAudits(fromBlock, toBlock),
    queryModelAudits: (filter, fromBlock, toBlock) => cache.modelAudits(filter, fromBlock, toBlock),
    reportRound: async (agentId, serviceHash) => Number(await suite.kbf.reportRound(agentId, serviceHash)),
    serviceStatusByHash: async (agentId, serviceHash) => {
      const { verdict, epoch, flags, modelHash } = await statusOf(agentId, serviceHash)
      return { verdict, epoch, flags, modelHash }
    },
    recordedStatus: statusOf,
    requiredDiffReports: () => suite.kbf.requiredReports(VERIFIER_VERDICT.DIFF),
    checkFlags: modelCheckFlag,
    raisedFlags: modelCheckFlag,
    confirmationRoster: async () => {
      const auditors = await v2Roster(suite, epoch)
      return { auditors, payoutByAuditor: await v2Payouts(suite, epoch, auditors) }
    },
    revokedAuditors: (auditors) => v2RevokedAuditors(suite, epoch, auditors),
  }
}

/**
 * The billing service reports of `serviceEvents` about `auditedEpoch`, which is the epoch each was sent in. The log names
 * no epoch, so each is read with the `BillingModelAudited` event that closes its submission: the first later one of the
 * same transaction, auditor and model. A block range that spans an epoch's end thus keeps only that epoch's reports.
 */
export function filterBillingServiceAuditsByEpoch<T extends Pick<ReportEvent, 'transactionHash' | 'auditor' | 'modelHash' | 'logIndex'>>(
  serviceEvents: readonly T[], modelEvents: readonly ModelAuditedEvent[], auditedEpoch: bigint,
): T[] {
  const keyOf = (event: { transactionHash: string; auditor: string; modelHash: string }) => (
    `${event.transactionHash.toLowerCase()}:${getAddress(event.auditor)}:${normalized(event.modelHash)}`
  )
  const submissions = new Map<string, ModelAuditedEvent[]>()
  for (const event of [...modelEvents].sort((left, right) => left.logIndex - right.logIndex)) {
    submissions.set(keyOf(event), [...submissions.get(keyOf(event)) ?? [], event])
  }
  return serviceEvents.filter((event) => (
    submissions.get(keyOf(event))?.find((submission) => submission.logIndex > event.logIndex)?.epoch === auditedEpoch
  ))
}

/** The billing contract's reports about `epoch`, cached like KBF V2's. Null when it is not configured. */
export function v2BillingSource(suite: VerificationV2Suite, epoch: bigint, options?: { dataDir?: string | null }): V2ReportSource | null {
  const { billing } = suite
  if (!billing) return null
  const { cache, reads } = cachedReports(suite, epoch, suite.addresses.billingAudits!, billing, {
    queryServiceAudits: async (fromBlock, toBlock) => (await billing.queryServiceBillingAudits({}, fromBlock, toBlock)).map(asServiceBillingAudited),
    queryModelAudits: (_filter, fromBlock, toBlock) => billing.queryBillingModelAudits({}, fromBlock, toBlock),
  }, options?.dataDir)
  // Nobody is asked to confirm an observe-only check: a FAULT that names one beside another waits for the other alone.
  const requiredByCheck = async () => (await billing.checkConfigs()).map((check) => (billingCheckMode(check) === 'observe' ? 1 : check.requiredReports))
  return {
    label: 'billing',
    ...reads,
    queryServiceAudits: async (fromBlock, toBlock = 'latest') => {
      // One end for both queries: a submission mined between them would have service logs without their model event.
      const end = toBlock === 'latest' ? Number(await billing.latestBlockNumber()) : toBlock
      if (fromBlock !== undefined && end < fromBlock) return []
      const [services, models, observeMask, required] = await Promise.all([
        cache.serviceAudits(fromBlock, end), cache.modelAudits({}, fromBlock, end), billing.observeChecks(), requiredByCheck(),
      ])
      return filterBillingServiceAuditsByEpoch(services, models, epoch).map((event) => billingReportEvent(event, observeMask, required))
    },
    queryModelAudits: async (filter, fromBlock, toBlock) => (
      (await cache.modelAudits(filter, fromBlock, toBlock)).filter((event) => event.epoch === epoch)
    ),
    reportRound: async (agentId, serviceHash) => Number(await billing.reportRound(agentId, serviceHash)),
    serviceStatusByHash: async (agentId, serviceHash) => {
      const status = await billing.serviceStatus(agentId, serviceHash)
      return { verdict: status.verdict, epoch: status.epoch, flags: status.faultFlags, modelHash: status.modelHash }
    },
    recordedStatus: async (agentId, serviceHash) => {
      const [status, observeMask] = await Promise.all([billing.serviceStatus(agentId, serviceHash), billing.observeChecks()])
      return {
        modelHash: status.modelHash, verdict: status.verdict, epoch: status.epoch,
        // Observe-only bits count as recorded: one nobody else saw is no reason to send a recorded verdict again.
        flags: status.faultFlags | status.observedFlags | observeMask, updatedAt: Number(status.updatedAt),
      }
    },
    requiredDiffReports: async () => Math.max(1, ...(await billing.checkConfigs())
      .filter((check) => billingCheckMode(check) === 'penalty').map(({ requiredReports }) => requiredReports)),
    checkMasks: async () => {
      const [enabled, observe, required] = await Promise.all([billing.enabledChecks(), billing.observeChecks(), requiredByCheck()])
      return { enabled, observe, requiredByCheck: required }
    },
    checkFlags: billingCheckFlags,
    raisedFlags: raisedBillingFlags,
    confirmationRoster: async () => {
      const auditors = await v2Roster(suite, epoch, AUDITOR_ROLE.BILLING)
      return { auditors, payoutByAuditor: await v2Payouts(suite, epoch, auditors) }
    },
    revokedAuditors: (auditors) => v2RevokedAuditors(suite, epoch, auditors, AUDITOR_ROLE.BILLING),
  }
}

/** The report sources of every configured contract, KBF V2's first, also one that is attached nowhere (`v2ReportSources`). */
export function v2ConfiguredSources(suite: VerificationV2Suite, epoch: bigint, options?: { dataDir?: string | null }): V2ReportSource[] {
  const billing = v2BillingSource(suite, epoch, options)
  return [v2ReportSource(suite, epoch, options), ...(billing ? [billing] : [])]
}

/**
 * Whether the billing audits take part in this epoch's work: configured and in a verification registry slot. Everything
 * that plans a paid audit asks here, so a contract the owner took out asks for no stand-in, first look or confirmation.
 * A check that fails counts as taken out: nothing is paid on a guess, and KBF V2 goes on without billing until the next run.
 */
async function billingTakesPart(suite: AuditorRegistrySuite): Promise<boolean> {
  if (!suite.billing) return false
  try {
    return await suite.billingAttached?.() ?? true
  } catch (error) {
    console.warn(`Could not read whether the billing audits are attached (${asError(error).message}); this time only KBF V2 is planned for`)
    return false
  }
}

/** The report sources of `epoch` that take part now: KBF V2's, then the billing audits' while they are attached. */
export async function v2ReportSources(suite: VerificationV2Suite, epoch: bigint, options?: { dataDir?: string | null }): Promise<V2ReportSource[]> {
  const sources = v2ConfiguredSources(suite, epoch, options)
  return sources.length === 1 || await billingTakesPart(suite) ? sources : sources.slice(0, 1)
}

/** The auditors that hold `role`, sorted: a contract's rotation roster (KBF V2's by default). */
export async function v2Roster(suite: Pick<VerificationV2Suite, 'auditorRegistry'>, epoch: bigint, role: number = AUDITOR_ROLE.KBF): Promise<string[]> {
  return sortRoster(await suite.auditorRegistry.auditorsAt(epoch, role))
}

/** What the auditor registry readers need of the suite: without `billing`, only the KBF role reports. */
type AuditorRegistrySuite = Pick<VerificationV2Suite, 'auditorRegistry'> & Partial<Pick<VerificationV2Suite, 'refreshAuditorRegistry'>>
  & Partial<Pick<VerificationV2Suite, 'billingAttached'>> & { billing?: unknown }

/** The auditors that can report to each audit contract that takes part now, in `v2ReportSources` order: whose first looks it takes. */
export async function v2Rosters(suite: AuditorRegistrySuite, epoch: bigint): Promise<string[][]> {
  const roles = await billingTakesPart(suite) ? [AUDITOR_ROLE.KBF, AUDITOR_ROLE.BILLING] : [AUDITOR_ROLE.KBF]
  return Promise.all(roles.map((role) => v2Roster(suite, epoch, role)))
}

/** Those of `auditors` (the keys that reported this epoch) that no longer hold `role`: no work is given to them. */
export async function v2RevokedAuditors(
  suite: Pick<VerificationV2Suite, 'auditorRegistry'>, epoch: bigint, auditors: readonly string[], role: number = AUDITOR_ROLE.KBF,
): Promise<Set<string>> {
  const keys = sortRoster(auditors)
  const active = await Promise.all(keys.map((auditor) => suite.auditorRegistry.canActAt(auditor, epoch, role)))
  return new Set(keys.filter((_, index) => !active[index]))
}

/**
 * Whether `auditor` can still act this epoch for an audit contract that takes part now: `verifier run`'s approval gate.
 * Without the KBF role a failed read is thrown, never taken for a removed auditor.
 */
export async function v2CanAct(suite: AuditorRegistrySuite, auditor: string, epoch: bigint): Promise<boolean> {
  await suite.refreshAuditorRegistry?.()
  const holds = (role: number) => suite.auditorRegistry.canActAt(auditor, epoch, role)
  if (await holds(AUDITOR_ROLE.KBF)) return true
  return Boolean(suite.billing) && await holds(AUDITOR_ROLE.BILLING) && (await suite.billingAttached?.() ?? true)
}
