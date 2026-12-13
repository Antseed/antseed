import { getAddress } from 'ethers'
import type { ModelAuditedEvent, ServiceAuditedEvent, VerificationV2Suite, VerifierVerdict } from '@antseed/node/payments'
import type { PublishedFlagChain, SameCheckCandidate, SameCheckDecision } from '../same-check.js'
import type { ModelAuditSellerResultV1 } from '../model-audit.js'

/** A row the V2 publishers dropped before sending, with why. */
export interface DroppedRow {
  agentId: bigint
  serviceHash: string
  reason: string
}

/** Rows sorted as the V2 audits require: by agent id, then service hash, strictly ascending. */
export function sortRows<T extends { agentId: bigint; serviceHash: string }>(rows: readonly T[]): T[] {
  return [...rows].sort((left, right) => (left.agentId === right.agentId
    ? (BigInt(left.serviceHash) < BigInt(right.serviceHash) ? -1 : BigInt(left.serviceHash) > BigInt(right.serviceHash) ? 1 : 0)
    : left.agentId < right.agentId ? -1 : 1))
}

/**
 * The agents this auditor may not report on: owned by its signing address or by its payout address at the epoch.
 * The contracts revert the whole batch (`SelfAudit`) on one such row. An agent whose owner cannot be read is kept:
 * the contracts skip unknown agents themselves.
 */
export async function selfOwnedAgents(suite: VerificationV2Suite, agentIds: readonly bigint[], self: string, payout: string): Promise<Set<bigint>> {
  const own = new Set<bigint>()
  const mine = new Set([getAddress(self), getAddress(payout)])
  const ids = [...new Set(agentIds)]
  // The identity registry is read once for the batch; an owner that cannot be read is an Error here.
  const owners = await suite.agentOwners(ids)
  ids.forEach((agentId, index) => {
    const owner = owners[index]
    if (typeof owner === 'string' && mine.has(getAddress(owner))) own.add(agentId)
  })
  return own
}

/** A V2 service event in the shape the same-check reads (`ServiceAuditedEvent`): billing FAULT is its DIFF (both 2). */
export function asServiceAudited(event: {
  agentId: bigint; serviceHash: string; auditor: string; modelHash: string; verdict: number; round: bigint
  reports: number; required: number; blockNumber: number; logIndex: number; transactionHash: string
}): ServiceAuditedEvent {
  return {
    agentId: event.agentId, serviceHash: event.serviceHash, auditor: event.auditor, modelHash: event.modelHash,
    verdict: event.verdict as VerifierVerdict, round: Number(event.round), reports: event.reports, required: event.required,
    blockNumber: event.blockNumber, logIndex: event.logIndex, transactionHash: event.transactionHash,
  }
}

/** The same-check's chain over one V2 audit: its `ModelAudited`-shaped events and its live report round. */
export function v2FlagChain(input: {
  provider: PublishedFlagChain['provider']
  modelAudits: (filter: { modelHash: string; auditor: string }, fromBlock: number) => Promise<ModelAuditedEvent[]>
  reportRound: (agentId: bigint, serviceHash: string) => Promise<bigint>
}): PublishedFlagChain {
  return {
    queryModelAudits: (filter, fromBlock) => input.modelAudits({ modelHash: filter.model, auditor: filter.auditor }, fromBlock),
    reportRound: async (agentId, serviceHash) => Number(await input.reportRound(agentId, serviceHash)),
    provider: input.provider,
  }
}

/** The same-check's candidate for one row, with one subject's verdict and checks. */
export function sameCheckCandidate(row: ModelAuditSellerResultV1, verdict: number, flaggedBy: SameCheckCandidate['flaggedBy'], passedBy: SameCheckCandidate['passedBy']): SameCheckCandidate {
  return {
    agentId: BigInt(row.agentId),
    serviceHash: row.serviceHash,
    verdict: verdict as VerifierVerdict,
    auditedAt: row.auditedAt ?? 0,
    peerId: row.peerId,
    flaggedBy,
    passedBy,
    ...(row.betweenBy ? { betweenBy: row.betweenBy } : {}),
    ...(row.confirming ? { confirming: row.confirming } : {}),
  }
}

/** Whether a same-check decision lets the row go out, and why not. */
export function sameCheckDrop(decision: SameCheckDecision | null | undefined): string | null {
  if (!decision || decision.kind === 'send') return null
  return decision.reason
}
