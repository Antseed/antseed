import type { AbstractProvider } from 'ethers'
import { BILLING_VERDICT, KBF_V2_VERDICT, type ModelAuditedEvent, type VerificationV2Suite, type VerifierVerdict } from '@antseed/node/payments'
import type { ReportEvent } from './pending-confirmations.js'
import { readDutyRoster, readPaidRoster } from './publish/duty.js'
import { asServiceAudited } from './publish/v2-common.js'

/**
 * What `verifier run` reads from the V2 contracts (M005), when they are configured, in the shape its M003 readers take
 * (`pending-confirmations.ts`, `audit-handover.ts`, `same-check.ts`, `diff-hold.ts`):
 *
 * - the roster and rotation: every auditor holding ROLE_KBF or ROLE_BILLING (`readPaidRoster`), sorted, as the duties
 *   (`publish/duty.ts`) read it, so the model rotation and the duty rotation agree;
 * - the approval gate: whether the auditor can still act this epoch in either role;
 * - the reports: one source per audit contract (KBF V2, billing). A billing FAULT waits for its second report as a
 *   KBF DIFF does, so each source's waiting reports become confirmation targets on their own, and a seller with both
 *   is audited once.
 */

/** One V2 audit contract's reports, as the M003 readers take them. */
export interface V2ReportSource {
  label: 'KBF V2' | 'billing'
  contractAddress: string
  deploymentBlock: number | undefined
  provider: AbstractProvider
  firstBlockAtOrAfter(timestamp: number, floor?: number): Promise<number>
  queryServiceAudits(agentId: null, service: null, fromBlock?: number, toBlock?: number | 'latest'): Promise<ReportEvent[]>
  queryModelAudits(filter: { model?: string | null; auditor?: string | null }, fromBlock?: number, toBlock?: number | 'latest'): Promise<ModelAuditedEvent[]>
  reportRound(agentId: bigint, serviceHash: string): Promise<number>
  /** The stored verdict and the epoch it was recorded in, with a billing FAULT as a DIFF (both 2). */
  serviceStatusByHash(agentId: bigint, serviceHash: string): Promise<{ verdict: VerifierVerdict; epoch: bigint }>
  /** Reports a DIFF needs (KBF V2), or that a FAULT or observe-only check bit needs (billing's `requiredFaultReports`). */
  requiredDiffReports(): Promise<number | null>
}

async function firstBlock(suite: VerificationV2Suite, timestamp: number, floor = 0): Promise<number> {
  const first = await suite.boundaries.firstBlockAtOrAfter(BigInt(timestamp), floor)
  // No block at or after it yet: nothing was reported since, so the scan starts past the head.
  return first === null ? Number(await suite.boundaries.latestBlockNumber()) + 1 : Number(first)
}

/** The KBF V2 and billing report sources of `epoch` (billing reads its round at that epoch). */
export function v2ReportSources(suite: VerificationV2Suite, epoch: bigint): V2ReportSource[] {
  const provider = suite.provider
  const kbf: V2ReportSource = {
    label: 'KBF V2',
    contractAddress: suite.addresses.kbfAuditsV2,
    deploymentBlock: suite.kbf.deploymentBlock,
    provider,
    firstBlockAtOrAfter: (timestamp, floor) => firstBlock(suite, timestamp, floor),
    queryServiceAudits: async (_agentId, _service, fromBlock, toBlock) => (await suite.kbf.queryServiceAudits({}, fromBlock, toBlock)).map(asServiceAudited),
    queryModelAudits: (filter, fromBlock, toBlock) => suite.kbf.queryModelAudits({
      ...(filter.model ? { modelHash: filter.model } : {}), ...(filter.auditor ? { auditor: filter.auditor } : {}),
    }, fromBlock, toBlock),
    reportRound: async (agentId, serviceHash) => Number(await suite.kbf.reportRound(agentId, serviceHash)),
    serviceStatusByHash: async (agentId, serviceHash) => {
      const status = await suite.kbf.serviceStatus(agentId, serviceHash)
      return { verdict: status.verdict as VerifierVerdict, epoch: status.epoch }
    },
    requiredDiffReports: () => suite.kbf.requiredReports(KBF_V2_VERDICT.DIFF),
  }
  const billing: V2ReportSource = {
    label: 'billing',
    contractAddress: suite.addresses.billingAudits,
    deploymentBlock: suite.billing.deploymentBlock,
    provider,
    firstBlockAtOrAfter: (timestamp, floor) => firstBlock(suite, timestamp, floor),
    // The bits on a CLEAN or UNDETERMINED are all observe-only (the contract refuses others); they wait for their own
    // confirmation. A FAULT waits as a DIFF does.
    queryServiceAudits: async (_agentId, _service, fromBlock, toBlock) => (await suite.billing.queryServiceBillingAudits({}, fromBlock, toBlock))
      .map((event) => ({ ...asServiceAudited(event), observedFlags: event.verdict === BILLING_VERDICT.FAULT ? 0 : event.faultFlags })),
    queryModelAudits: (filter, fromBlock, toBlock) => suite.billing.queryBillingModelAudits({
      ...(filter.model ? { modelHash: filter.model } : {}), ...(filter.auditor ? { auditor: filter.auditor } : {}), epoch,
    }, fromBlock, toBlock),
    reportRound: async (agentId, serviceHash) => Number(await suite.billing.reportRoundAt(epoch, agentId, serviceHash)),
    serviceStatusByHash: async (agentId, serviceHash) => {
      const status = await suite.billing.serviceStatus(agentId, serviceHash)
      return { verdict: status.verdict as VerifierVerdict, epoch: status.epoch }
    },
    requiredDiffReports: () => suite.billing.requiredFaultReports(),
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
