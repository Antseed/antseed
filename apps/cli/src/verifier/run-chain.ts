import { ZeroAddress, getAddress, type AbstractProvider } from 'ethers'
import {
  AUDITOR_ROLE, VERIFIER_VERDICT,
  type BillingAuditsClient, type ModelAuditedEvent, type ServiceBillingAuditedEvent, type VerificationV2Suite, type VerifierVerdict,
} from '@antseed/node/payments'
import type { AuditCheckId } from './audit-checks.js'
import type { ReportEvent } from './pending-confirmations.js'
import { canActInPaidRole, paidRoles, sortRoster, type AuditorRegistrySuite } from './publish/duty.js'
import { billingCheckFlags, modelCheckFlag } from './publish/projection.js'
import { asServiceAudited, billingReportEvent } from './publish/v2-common.js'
import type { RecordedStatus } from './submission-delta.js'
import { normalized } from './utils.js'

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
  provider: AbstractProvider
  firstBlockAtOrAfter(timestamp: number, floor?: number): Promise<number>
  queryServiceAudits(agentId: null, service: null, fromBlock?: number, toBlock?: number | 'latest'): Promise<ReportEvent[]>
  queryModelAudits(filter: { model?: string | null; auditor?: string | null }, fromBlock?: number, toBlock?: number | 'latest'): Promise<ModelAuditedEvent[]>
  reportRound(agentId: bigint, serviceHash: string): Promise<number>
  /** The stored verdict, the epoch and model it was recorded for, and the check bits recorded with a DIFF. */
  serviceStatusByHash(agentId: bigint, serviceHash: string): Promise<{
    verdict: VerifierVerdict; epoch: bigint; flags: number; modelHash: string
  }>
  /** The whole stored verdict, for what this auditor already has on chain (`submission-delta.ts`). */
  recordedStatus(agentId: bigint, serviceHash: string): Promise<RecordedStatus>
  /** Reports a DIFF (a billing FAULT) needs, per check. */
  requiredDiffReports(): Promise<number>
  /** The contract's check bits a test's flag can stand for, 0 for a test it has none for (`PublishedFlagReader`). */
  checkFlags(check: AuditCheckId): number
  /** Auditors that can confirm this contract's reports now, and each one's payout address at the epoch. */
  confirmationRoster(): Promise<{ auditors: string[]; payoutByAuditor: Map<string, string> }>
  /** Who `auditor`'s reports of the epoch count for. */
  payoutOf(auditor: string): Promise<string>
  /** Those of `auditors` that can no longer act: their reports no longer count. */
  revokedAuditors(auditors: readonly string[]): Promise<Set<string>>
}

/** The first block of `epoch`, which starts at `timestamp`: as the boundaries contract recorded it, else by a search. */
async function firstBlock(suite: VerificationV2Suite, epoch: bigint, timestamp: number, floor = 0): Promise<number> {
  // A boundary that cannot be read is searched like one that was never recorded.
  const recorded = suite.boundaries ? await suite.boundaries.epochStartBlock(epoch).catch(() => 0n) : 0n
  if (recorded > 0n) return Number(recorded)
  const first = await suite.firstBlockAtOrAfter(BigInt(timestamp), floor)
  // No block at or after it yet: nothing was reported since, so the scan starts past the head.
  return first === null ? Number(await suite.registry.latestBlockNumber()) + 1 : Number(first)
}

/** Auditors holding `role` that can act now, sorted. */
export async function v2RoleRoster(suite: Pick<VerificationV2Suite, 'auditorRegistry'>, epoch: bigint, role: number): Promise<string[]> {
  return sortRoster(await suite.auditorRegistry.auditorsAt(epoch, role))
}

/** Each auditor's payout address at `epoch`, by checksummed auditor address. */
export async function v2Payouts(suite: Pick<VerificationV2Suite, 'auditorRegistry'>, epoch: bigint, auditors: readonly string[]): Promise<Map<string, string>> {
  return new Map(await Promise.all(auditors.map(async (auditor) => [getAddress(auditor), await payoutOf(suite, epoch, auditor)] as const)))
}

/** `auditor`'s payout address at `epoch`; an auditor without one is its own. */
async function payoutOf(suite: Pick<VerificationV2Suite, 'auditorRegistry'>, epoch: bigint, auditor: string): Promise<string> {
  const payout = await suite.auditorRegistry.payoutOfAt(auditor, epoch)
  return getAddress(payout === ZeroAddress ? auditor : payout)
}

/** The KBF V2 contract's reports of `epoch`. */
export function v2ReportSource(suite: VerificationV2Suite, epoch: bigint): V2ReportSource {
  return {
    label: 'KBF V2',
    contractAddress: suite.addresses.kbfAuditsV2,
    deploymentBlock: suite.kbf.deploymentBlock,
    provider: suite.provider,
    firstBlockAtOrAfter: (timestamp, floor) => firstBlock(suite, epoch, timestamp, floor),
    queryServiceAudits: async (_agentId, _service, fromBlock, toBlock) => (await suite.kbf.queryServiceAudits({}, fromBlock, toBlock)).map(asServiceAudited),
    queryModelAudits: (filter, fromBlock, toBlock) => suite.kbf.queryModelAudits({
      ...(filter.model ? { modelHash: filter.model } : {}), ...(filter.auditor ? { auditor: filter.auditor } : {}),
    }, fromBlock, toBlock),
    reportRound: async (agentId, serviceHash) => Number(await suite.kbf.reportRound(agentId, serviceHash)),
    serviceStatusByHash: async (agentId, serviceHash) => {
      const status = await suite.kbf.serviceStatus(agentId, serviceHash)
      return { verdict: status.verdict, epoch: status.epoch, flags: status.diffChecks, modelHash: status.modelHash }
    },
    recordedStatus: async (agentId, serviceHash) => {
      const status = await suite.kbf.serviceStatus(agentId, serviceHash)
      return {
        modelHash: status.modelHash, verdict: status.verdict, epoch: status.epoch,
        flags: status.diffChecks, updatedAt: Number(status.updatedAt),
      }
    },
    requiredDiffReports: () => suite.kbf.requiredReports(VERIFIER_VERDICT.DIFF),
    checkFlags: modelCheckFlag,
    confirmationRoster: async () => {
      const auditors = await v2RoleRoster(suite, epoch, AUDITOR_ROLE.KBF)
      return { auditors, payoutByAuditor: await v2Payouts(suite, epoch, auditors) }
    },
    payoutOf: (auditor) => payoutOf(suite, epoch, auditor),
    revokedAuditors: (auditors) => v2RevokedAuditors(suite, epoch, auditors),
  }
}

/** The billing contract's observe-only bits: enabled, with no penalty. */
export function billingObserveMask(billing: Pick<BillingAuditsClient, 'observeChecks'>): Promise<number> {
  return billing.observeChecks()
}

/**
 * The `ServiceBillingAudited` logs about `auditedEpoch`, which is the epoch each was sent in. The log names no epoch, so each
 * is read with the `BillingModelAudited` event that closes its submission: the first later one of the same transaction,
 * auditor and model. A block range that spans an epoch's end thus keeps only that epoch's reports.
 */
export function filterBillingServiceAuditsByEpoch(
  serviceEvents: readonly ServiceBillingAuditedEvent[], modelEvents: readonly ModelAuditedEvent[], auditedEpoch: bigint,
): ServiceBillingAuditedEvent[] {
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

/** The billing service reports in `[fromBlock, toBlock]` about `auditedEpoch`. */
export async function queryBillingServiceAuditsForEpoch(
  billing: Pick<BillingAuditsClient, 'queryServiceBillingAudits' | 'queryBillingModelAudits' | 'latestBlockNumber'>,
  auditedEpoch: bigint, fromBlock?: number, toBlock: number | 'latest' = 'latest',
): Promise<ServiceBillingAuditedEvent[]> {
  // One end for both queries: a submission mined between them would have service logs without their model event.
  const end = toBlock === 'latest' ? Number(await billing.latestBlockNumber()) : toBlock
  if (fromBlock !== undefined && end < fromBlock) return []
  // Every model event, of any epoch: the range may span an epoch's end.
  const [serviceEvents, modelEvents] = await Promise.all([
    billing.queryServiceBillingAudits({}, fromBlock, end),
    billing.queryBillingModelAudits({}, fromBlock, end),
  ])
  return filterBillingServiceAuditsByEpoch(serviceEvents, modelEvents, auditedEpoch)
}

/** The billing contract's reports about `epoch`. Null when it is not configured. */
export function v2BillingSource(suite: VerificationV2Suite, epoch: bigint): V2ReportSource | null {
  const { billing } = suite
  const contractAddress = suite.addresses.billingAudits
  if (!billing || !contractAddress) return null
  return {
    label: 'billing',
    contractAddress,
    deploymentBlock: billing.deploymentBlock,
    provider: suite.provider,
    firstBlockAtOrAfter: (timestamp, floor) => firstBlock(suite, epoch, timestamp, floor),
    queryServiceAudits: async (_agentId, _service, fromBlock, toBlock) => {
      const [events, observeMask] = await Promise.all([
        queryBillingServiceAuditsForEpoch(billing, epoch, fromBlock, toBlock), billingObserveMask(billing),
      ])
      return events.map((event) => billingReportEvent(event, observeMask))
    },
    queryModelAudits: (filter, fromBlock, toBlock) => billing.queryBillingModelAudits({
      ...(filter.model ? { modelHash: filter.model } : {}), ...(filter.auditor ? { auditor: filter.auditor } : {}), epoch,
    }, fromBlock, toBlock),
    reportRound: async (agentId, serviceHash) => Number(await billing.reportRound(agentId, serviceHash)),
    serviceStatusByHash: async (agentId, serviceHash) => {
      const status = await billing.serviceStatus(agentId, serviceHash)
      return { verdict: status.verdict, epoch: status.epoch, flags: status.faultFlags, modelHash: status.modelHash }
    },
    recordedStatus: async (agentId, serviceHash) => {
      const [status, observeMask] = await Promise.all([billing.serviceStatus(agentId, serviceHash), billingObserveMask(billing)])
      return {
        modelHash: status.modelHash, verdict: status.verdict, epoch: status.epoch,
        // Observe-only bits count as recorded: one nobody else saw is no reason to send a recorded verdict again.
        flags: status.faultFlags | status.observedFlags | observeMask, updatedAt: Number(status.updatedAt),
      }
    },
    requiredDiffReports: () => billing.requiredFaultReports(),
    checkFlags: billingCheckFlags,
    confirmationRoster: async () => {
      const auditors = await v2RoleRoster(suite, epoch, AUDITOR_ROLE.BILLING)
      return { auditors, payoutByAuditor: await v2Payouts(suite, epoch, auditors) }
    },
    payoutOf: (auditor) => payoutOf(suite, epoch, auditor),
    revokedAuditors: (auditors) => v2RevokedAuditors(suite, epoch, auditors, AUDITOR_ROLE.BILLING),
  }
}

/** The report sources of `epoch`: KBF V2's, then the billing audits' where they are configured. */
export function v2ReportSources(suite: VerificationV2Suite, epoch: bigint): V2ReportSource[] {
  const billing = v2BillingSource(suite, epoch)
  return [v2ReportSource(suite, epoch), ...(billing ? [billing] : [])]
}

/** The auditors that can report to each configured audit contract, in `v2ReportSources` order: whose first looks it takes. */
export async function v2Rosters(suite: VerificationV2Suite, epoch: bigint): Promise<string[][]> {
  return Promise.all(paidRoles(suite).map((role) => v2RoleRoster(suite, epoch, role)))
}

/** Those of `auditors` (the keys that reported this epoch) that no longer hold `role`: no work is given to them. */
export async function v2RevokedAuditors(
  suite: Pick<VerificationV2Suite, 'auditorRegistry'>, epoch: bigint, auditors: readonly string[], role: number = AUDITOR_ROLE.KBF,
): Promise<Set<string>> {
  const keys = sortRoster(auditors)
  const active = await Promise.all(keys.map((auditor) => suite.auditorRegistry.canActAt(auditor, epoch, role)))
  return new Set(keys.filter((_, index) => !active[index]))
}

/** Whether `auditor` can still act this epoch in a paid role: `verifier run`'s approval gate. */
export async function v2CanAct(suite: AuditorRegistrySuite, auditor: string, epoch: bigint): Promise<boolean> {
  return canActInPaidRole(suite, auditor, epoch)
}
