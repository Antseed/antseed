import { getAddress } from 'ethers'
import { VERIFIER_VERDICT } from '@antseed/node/payments'
import { diffHolds } from '../diff-hold.js'
import { resultTimeKey, sentAuditTimes } from '../model-audit.js'
import type { ModuleReports } from '../module-reports.js'
import { dropSettledConfirmations, type PendingConfirmation } from '../pending-confirmations.js'
import type { V2ReportSource } from '../run-chain.js'
import { sameCheckFilter, type PublishedFlagReader } from '../same-check.js'
import { alreadyOnChainFilter } from '../submission-delta.js'
import type { TestTimingConfig } from '../test-timing.js'
import { opinionKey, thirdOpinionFilter } from '../third-opinion.js'
import { EXCESSIVE_PRICE_BIT, probeBillingEvents } from './billing.js'
import type { ModuleGuards } from './v2-common.js'

/** The reports (`opinionKey`) whose confirmer this auditor is, among `pending`. */
export function confirmationTurns(pending: readonly PendingConfirmation[]): Set<string> {
  return new Set(pending.filter((entry) => entry.mine).map((entry) => opinionKey(entry.agentId, entry.serviceHash, entry.modelHash)))
}

/**
 * The guards of one audit contract (`guardRows`) over its reports as `reports` read them: each contract is judged by its
 * own reports and its own confirmation roster, since a KBF DIFF and a billing FAULT on one seller are two findings.
 * Billing has no DIFF hold (its faults end with their own epochs), and its excessive-price reports are no opinion.
 */
export async function moduleGuards(input: {
  source: V2ReportSource
  reports: ModuleReports
  auditor: string
  epoch: bigint
  evidenceDir: string
  reader: PublishedFlagReader
  diffHoldEpochs: number
  timing?: TestTimingConfig | null
}): Promise<ModuleGuards> {
  const { source, auditor, epoch, reader } = input
  const { events, revoked, pending } = input.reports
  const billing = source.label === 'billing'
  const opinions = billing ? probeBillingEvents(events) : events
  // The finish times of what this auditor sent to this contract from any run here, read once when a report needs them.
  let sentTimes: ReturnType<typeof sentAuditTimes> | null = null
  const thirdOpinion = thirdOpinionFilter({ events: opinions, auditor, myConfirmations: confirmationTurns(pending), revoked })
  // Each check is counted by itself, so a check two auditors did not both flag asks a further auditor
  // (`pendingConfirmations`): that one answers it although the seller has two opinions.
  const asked = confirmationTurns(await dropSettledConfirmations(pending, source, epoch))
  return {
    alreadyOnChain: alreadyOnChainFilter({
      events, auditor, epoch,
      reader: {
        reportRound: (agentId, service) => source.reportRound(agentId, service),
        recordedStatus: (agentId, service) => source.recordedStatus(agentId, service),
        blockTimestamp: reader.blockTimestamp,
      },
      reportedAuditTime: async (own, candidate) => {
        if (!own.transactionHash) return null
        sentTimes ??= source.provider.getNetwork()
          .then(({ chainId }) => sentAuditTimes(input.evidenceDir, chainId, getAddress(source.contractAddress)))
        return (await sentTimes).get(own.transactionHash.toLowerCase())?.[resultTimeKey(candidate.agentId, candidate.serviceHash)] ?? null
      },
      // KBF V2 moves the round whenever it records a DIFF or an UNDETERMINED, billing whenever a FAULT changes.
      roundMovers: billing ? [VERIFIER_VERDICT.DIFF] : [VERIFIER_VERDICT.DIFF, VERIFIER_VERDICT.UNDETERMINED],
      ...(billing ? { publicFlags: EXCESSIVE_PRICE_BIT } : {}),
    }),
    ...(billing ? {} : { diffHold: diffHolds({ epoch, holdEpochs: input.diffHoldEpochs, reader: source }).filter }),
    thirdOpinion: async (modelHash, candidates) => {
      const reasons = await thirdOpinion(modelHash, candidates)
      return reasons.map((reason, index) => (
        reason && asked.has(opinionKey(candidates[index]!.agentId, candidates[index]!.serviceHash, modelHash)) ? null : reason
      ))
    },
    sameCheck: sameCheckFilter({
      events: opinions, auditor, reader, revoked, timing: input.timing, ...(source.allowPriceOnly ? { allowPriceOnly: true } : {}),
    }),
  }
}
