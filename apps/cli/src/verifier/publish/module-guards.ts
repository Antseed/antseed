import { getAddress } from 'ethers'
import { diffHolds } from '../diff-hold.js'
import { resultTimeKey, sentAuditTimes } from '../model-audit.js'
import { resolveOpinionEvents, type ModuleReports } from '../module-reports.js'
import { dropSettledConfirmations, type PendingConfirmation } from '../pending-confirmations.js'
import type { V2ReportSource } from '../run-chain.js'
import { sameCheckFilter, type PublishedFlagReader } from '../same-check.js'
import { BILLING_ROUND_MOVERS, KBF_ROUND_MOVERS, alreadyOnChainFilter } from '../submission-delta.js'
import type { TestTimingConfig } from '../test-timing.js'
import { opinionKey, thirdOpinionFilter } from '../third-opinion.js'
import type { ModuleGuards } from './v2-common.js'

/** The reports (`opinionKey`) whose confirmer this auditor is, among `pending`. */
export function confirmationTurns(pending: readonly PendingConfirmation[]): Set<string> {
  return new Set(pending.filter((entry) => entry.mine).map((entry) => opinionKey(entry.agentId, entry.serviceHash, entry.modelHash)))
}

/** Assigned, unsettled DIFF confirmations that still have check bits waiting for a second voter. */
export function pendingDiffCheckTurns(pending: readonly PendingConfirmation[]): Set<string> {
  return new Set(
    pending
      .filter((entry) => entry.mine && entry.waitingChecks !== 0)
      .map((entry) => opinionKey(entry.agentId, entry.serviceHash, entry.modelHash)),
  )
}

/**
 * The guards of one audit contract (`guardRows`) over its reports as `reports` read them. The contract counts payout
 * addresses, so every guard takes a report of another key of the same operator as this auditor's own. Waiting votes
 * reset by a role revocation or registry swap, or sent by a signer that can no longer act, are retired; verdicts
 * already recorded on-chain for this epoch still stand. The DIFF hold is KBF V2's
 * alone: a billing FAULT carries its own penalty and expiry.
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
  const { revoked, revocations, registrySwaps, pending } = input.reports
  const resets = revocations.length > 0 ? revocations : (registrySwaps ?? [])
  const events = input.reports.events.filter((event) => !revoked.has(getAddress(event.auditor)))
  const activeOpinionEvents = input.reports.opinionEvents ?? await resolveOpinionEvents({
    events: input.reports.events,
    revoked,
    resets,
    epoch,
    serviceStatusByHash: (agentId, serviceHash) => source.serviceStatusByHash(agentId, serviceHash),
  })
  const voter = await source.payoutOf(auditor)
  // The finish times of what this auditor sent to this contract from any run here, read once when a report needs them.
  let sentTimes: ReturnType<typeof sentAuditTimes> | null = null
  // The reports this auditor is asked to confirm now; a settled one has nothing left to confirm.
  const unsettled = await dropSettledConfirmations(pending, source, epoch)
  const asked = confirmationTurns(unsettled)
  // Only DIFF confirmations with pending check bits may override third-opinion rejection (e.g., two different
  // checks flagged by two auditors); UNDETERMINED-only turns must stay behind the prior-SAME guard.
  const askedDiffChecks = pendingDiffCheckTurns(unsettled)
  const thirdOpinion = thirdOpinionFilter({ events: activeOpinionEvents, auditor: voter, myConfirmations: asked })
  return {
    alreadyOnChain: alreadyOnChainFilter({
      events, auditor: voter, epoch, revocations,
      roundMovers: source.label === 'billing' ? BILLING_ROUND_MOVERS : KBF_ROUND_MOVERS,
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
    }),
    ...(source.label === 'billing' ? {} : { diffHold: diffHolds({ epoch, holdEpochs: input.diffHoldEpochs, reader: source }).filter }),
    // Each check is counted by itself, so a check two auditors did not both flag asks a further auditor
    // (`pendingConfirmations`): that one answers it although the seller has two opinions.
    thirdOpinion: async (modelHash, candidates) => {
      const reasons = await thirdOpinion(modelHash, candidates)
      return reasons.map((reason, index) => (
        reason && askedDiffChecks.has(opinionKey(candidates[index]!.agentId, candidates[index]!.serviceHash, modelHash)) ? null : reason
      ))
    },
    sameCheck: sameCheckFilter({ events: activeOpinionEvents, auditor: voter, reader, timing: input.timing }),
  }
}
