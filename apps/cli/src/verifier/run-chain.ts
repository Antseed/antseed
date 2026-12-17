import { getAddress, type AbstractProvider } from 'ethers'
import {
  AUDITOR_ROLE, KBF_V2_VERDICT,
  type ModelAuditedEvent, type ServiceBillingAuditedEvent, type V2ModelAuditedEvent, type VerificationV2Suite, type VerifierVerdict,
} from '@antseed/node/payments'
import type { ReportEvent } from './pending-confirmations.js'
import { readDutyRoster, readPaidRoster, sortRoster } from './publish/duty.js'
import { asServiceAudited, billingReportEvent } from './publish/v2-common.js'
import type { RecordedStatus } from './submission-delta.js'
import { normalized } from './utils.js'

/**
 * What `verifier run` reads from the V2 contracts (M005), in the shape its readers take
 * (`pending-confirmations.ts`, `audit-handover.ts`, `same-check.ts`, `diff-hold.ts`):
 *
 * - the roster and rotation: every auditor holding ROLE_KBF or ROLE_BILLING (`readPaidRoster`), sorted, as the duties
 *   (`publish/duty.ts`) read it, so the model rotation and the duty rotation agree;
 * - confirmation rosters: per-module (`AUDITOR_ROLE.KBF` / `AUDITOR_ROLE.BILLING`) filtered by `canActAt`, so a
 *   confirmation is assigned only to an auditor that can submit it to that module;
 * - the approval gate: whether the auditor can still act this epoch in either role;
 * - the reports: one source per audit contract (KBF V2, billing), carrying each event's check/flag mask and (for
 *   billing) scoped strictly to `auditedEpoch` via each service log's enclosing `BillingModelAudited` event.
 */

/** One V2 audit contract's reports, as the run's readers take them. */
export interface V2ReportSource {
  label: 'KBF V2' | 'billing'
  contractAddress: string
  deploymentBlock: number | undefined
  provider: AbstractProvider
  /** True on billing, whose standalone excessive-price submissions carry `excessivePrice` without `results`. */
  allowPriceOnly?: boolean
  firstBlockAtOrAfter(timestamp: number, floor?: number): Promise<number>
  queryServiceAudits(agentId: null, service: null, fromBlock?: number, toBlock?: number | 'latest'): Promise<ReportEvent[]>
  queryModelAudits(filter: { model?: string | null; auditor?: string | null }, fromBlock?: number, toBlock?: number | 'latest'): Promise<ModelAuditedEvent[]>
  reportRound(agentId: bigint, serviceHash: string): Promise<number>
  /**
   * The stored verdict, the epoch and model it was recorded for, and the penalizing check bits recorded with it, with a
   * billing FAULT as a DIFF (both 2).
   */
  serviceStatusByHash(agentId: bigint, serviceHash: string): Promise<{
    verdict: VerifierVerdict; epoch: bigint; flags: number; modelHash: string
  }>
  /** The whole stored verdict, for what this auditor already has on chain (`submission-delta.ts`). */
  recordedStatus(agentId: bigint, serviceHash: string): Promise<RecordedStatus>
  /** Reports a DIFF needs (KBF V2), or that a FAULT or observe-only check bit needs (billing's `requiredFaultReports`). */
  requiredDiffReports(): Promise<number | null>
  /** Auditors eligible to confirm this module's reports at the epoch (holding its role and able to act), plus revoked ones. */
  confirmationRoster(): Promise<{ auditors: string[]; revoked: Set<string> }>
}

async function firstBlock(suite: VerificationV2Suite, timestamp: number, floor = 0): Promise<number> {
  const first = await suite.boundaries.firstBlockAtOrAfter(BigInt(timestamp), floor)
  // No block at or after it yet: nothing was reported since, so the scan starts past the head.
  return first === null ? Number(await suite.boundaries.latestBlockNumber()) + 1 : Number(first)
}

/** The billing contract's observe-only bitmask (one `observeChecks()` view, falling back to `checkConfigs()`). */
export async function billingObserveMask(
  billing: Pick<VerificationV2Suite['billing'], 'observeChecks' | 'checkConfigs'>,
): Promise<number> {
  if (typeof billing.observeChecks === 'function') return billing.observeChecks()
  const configs = await billing.checkConfigs()
  return configs.reduce((mask, cfg, bit) => (cfg.enabled && cfg.penaltyBps === 0 ? mask | (1 << bit) : mask), 0)
}

/**
 * Pairs each `ServiceBillingAudited` log with its enclosing `BillingModelAudited` event — the first subsequent
 * `BillingModelAudited` in the same transaction with matching `auditor` and `modelHash` (`submitBillingAudit` emits N
 * service logs followed by 1 model log) — and returns only those whose enclosing event is for `auditedEpoch`.
 */
export function filterBillingServiceAuditsByEpoch(
  serviceEvents: readonly ServiceBillingAuditedEvent[],
  modelEvents: readonly V2ModelAuditedEvent[],
  auditedEpoch: bigint,
): ServiceBillingAuditedEvent[] {
  const keyOf = (txHash: string, auditor: string, modelHash: string) =>
    `${txHash.toLowerCase()}:${getAddress(auditor)}:${normalized(modelHash)}`
  const modelsByKey = new Map<string, V2ModelAuditedEvent[]>()
  for (const modelAudit of modelEvents) {
    const key = keyOf(modelAudit.transactionHash, modelAudit.auditor, modelAudit.modelHash)
    const list = modelsByKey.get(key)
    if (list) list.push(modelAudit)
    else modelsByKey.set(key, [modelAudit])
  }
  for (const list of modelsByKey.values()) list.sort((a, b) => a.logIndex - b.logIndex)
  const scoped: ServiceBillingAuditedEvent[] = []
  for (const event of serviceEvents) {
    const candidates = modelsByKey.get(keyOf(event.transactionHash, event.auditor, event.modelHash))
    if (!candidates) continue
    const enclosing = candidates.find((modelAudit) => modelAudit.logIndex > event.logIndex)
    if (enclosing && enclosing.epoch === auditedEpoch) scoped.push(event)
  }
  return scoped
}

/** Reads `ServiceBillingAudited` logs in `[fromBlock, toBlock]` belonging strictly to `auditedEpoch`. */
export async function queryBillingServiceAuditsForEpoch(
  billing: Pick<VerificationV2Suite['billing'], 'queryServiceBillingAudits' | 'queryBillingModelAudits'> & {
    latestBlockNumber?: () => Promise<bigint>
  },
  auditedEpoch: bigint,
  fromBlock?: number,
  toBlock: number | 'latest' = 'latest',
): Promise<ServiceBillingAuditedEvent[]> {
  const end = toBlock === 'latest' && typeof billing.latestBlockNumber === 'function'
    ? Number(await billing.latestBlockNumber())
    : toBlock
  if (fromBlock !== undefined && typeof end === 'number' && end < fromBlock) return []
  // Read every BillingModelAudited log in the range (not filtered by epoch) so a same-tx batch for epoch E followed by
  // E+1 pairs each service log with its own enclosing model event before filtering to `auditedEpoch`.
  const [serviceEvents, modelEvents] = await Promise.all([
    billing.queryServiceBillingAudits({}, fromBlock, end),
    billing.queryBillingModelAudits({}, fromBlock, end),
  ])
  return filterBillingServiceAuditsByEpoch(serviceEvents, modelEvents, auditedEpoch)
}

/** Auditors holding `role` at `epoch` that can act now (`canActAt`), sorted, and the role roster's inactive ones. */
export async function v2RoleRoster(
  suite: Pick<VerificationV2Suite, 'auditorRegistry'>,
  epoch: bigint,
  role: number,
): Promise<{ auditors: string[]; revoked: Set<string> }> {
  const roster = sortRoster(await suite.auditorRegistry.rosterAt(epoch, role))
  const active = await Promise.all(roster.map((auditor) => suite.auditorRegistry.canActAt(auditor, epoch, role)))
  return {
    auditors: roster.filter((_, index) => active[index]),
    revoked: new Set(roster.filter((_, index) => !active[index])),
  }
}

/** The KBF V2 and billing report sources of `epoch` (billing reads its round and events scoped to that epoch). */
export function v2ReportSources(suite: VerificationV2Suite, epoch: bigint): V2ReportSource[] {
  const provider = suite.provider
  const kbf: V2ReportSource = {
    label: 'KBF V2',
    contractAddress: suite.addresses.kbfAuditsV2,
    deploymentBlock: suite.kbf.deploymentBlock,
    provider,
    firstBlockAtOrAfter: (timestamp, floor) => firstBlock(suite, timestamp, floor),
    queryServiceAudits: async (_agentId, _service, fromBlock, toBlock) => (await suite.kbf.queryServiceAudits({}, fromBlock, toBlock))
      .map((event) => ({ ...asServiceAudited(event), checkFlags: event.verdict === KBF_V2_VERDICT.DIFF ? event.checks : 0 })),
    queryModelAudits: (filter, fromBlock, toBlock) => suite.kbf.queryModelAudits({
      ...(filter.model ? { modelHash: filter.model } : {}), ...(filter.auditor ? { auditor: filter.auditor } : {}),
    }, fromBlock, toBlock),
    reportRound: async (agentId, serviceHash) => Number(await suite.kbf.reportRound(agentId, serviceHash)),
    serviceStatusByHash: async (agentId, serviceHash) => {
      const status = await suite.kbf.serviceStatus(agentId, serviceHash)
      return { verdict: status.verdict as VerifierVerdict, epoch: status.epoch, flags: status.diffChecks, modelHash: status.modelHash }
    },
    recordedStatus: async (agentId, serviceHash) => {
      const status = await suite.kbf.serviceStatus(agentId, serviceHash)
      return {
        modelHash: status.modelHash, verdict: status.verdict as VerifierVerdict, epoch: status.epoch,
        flags: status.diffChecks, updatedAt: Number(status.updatedAt),
      }
    },
    requiredDiffReports: () => suite.kbf.requiredReports(KBF_V2_VERDICT.DIFF),
    confirmationRoster: () => v2RoleRoster(suite, epoch, AUDITOR_ROLE.KBF),
  }
  const billing: V2ReportSource = {
    label: 'billing',
    contractAddress: suite.addresses.billingAudits,
    deploymentBlock: suite.billing.deploymentBlock,
    provider,
    allowPriceOnly: true,
    firstBlockAtOrAfter: (timestamp, floor) => firstBlock(suite, timestamp, floor),
    // Scoped strictly to `epoch`.
    queryServiceAudits: async (_agentId, _service, fromBlock, toBlock) => {
      const [events, observeMask] = await Promise.all([
        queryBillingServiceAuditsForEpoch(suite.billing, epoch, fromBlock, toBlock),
        billingObserveMask(suite.billing),
      ])
      return events.map((event) => billingReportEvent(event, observeMask))
    },
    queryModelAudits: (filter, fromBlock, toBlock) => suite.billing.queryBillingModelAudits({
      ...(filter.model ? { modelHash: filter.model } : {}), ...(filter.auditor ? { auditor: filter.auditor } : {}), epoch,
    }, fromBlock, toBlock),
    reportRound: async (agentId, serviceHash) => Number(await suite.billing.reportRoundAt(epoch, agentId, serviceHash)),
    serviceStatusByHash: async (agentId, serviceHash) => {
      const status = await suite.billing.serviceStatus(agentId, serviceHash)
      return { verdict: status.verdict as VerifierVerdict, epoch: status.epoch, flags: status.faultFlags, modelHash: status.modelHash }
    },
    recordedStatus: async (agentId, serviceHash) => {
      const status = await suite.billing.serviceStatus(agentId, serviceHash)
      return {
        modelHash: status.modelHash, verdict: status.verdict as VerifierVerdict, epoch: status.epoch,
        flags: status.faultFlags | status.observedFlags, updatedAt: Number(status.updatedAt),
      }
    },
    requiredDiffReports: () => suite.billing.requiredFaultReports(),
    confirmationRoster: () => v2RoleRoster(suite, epoch, AUDITOR_ROLE.BILLING),
  }
  return [kbf, billing]
}

/** The epoch's paid auditors, sorted: the model rotation's roster and the duties'. */
export async function v2Roster(suite: VerificationV2Suite, epoch: bigint): Promise<string[]> {
  return readPaidRoster(suite, epoch)
}

/** Auditors of the epoch's roster that can no longer act in it (revoked, suspended): no work is given to them. */
export async function v2RevokedAuditors(suite: VerificationV2Suite, epoch: bigint): Promise<Set<string>> {
  const { roster, active } = await readDutyRoster(suite, epoch)
  return new Set(roster.filter((auditor) => !active(auditor)))
}

/** Whether `auditor` can still act this epoch in either paid role: `verifier run`'s approval gate. */
export async function v2CanAct(suite: VerificationV2Suite, auditor: string, epoch: bigint): Promise<boolean> {
  const { active } = await readDutyRoster(suite, epoch)
  return active(auditor)
}
