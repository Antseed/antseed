import type { AbstractSigner } from 'ethers'
import { AUDITOR_ROLE, KBF_V2_VERDICT, type KbfV2ServiceResult, type VerificationV2Suite } from '@antseed/node/payments'
import { resultTimeKey, type PreparedModelAudit } from '../model-audit.js'
import type { SameCheckCandidate, SameCheckDecision } from '../same-check.js'
import { projectModel } from './projection.js'
import { outcome, revertReason, type PublishOutcome } from './outcome.js'
import { sameCheckCandidate, sameCheckDrop, selfOwnedAgents, sortRows, type DroppedRow } from './v2-common.js'

/**
 * The KBF V2 audit of one prepared model audit: each seller's model verdict alone (`projectModel`), for the current
 * epoch only. Rows go out only when this auditor holds the KBF role now, the agent is not its own or its payout's, its
 * report this round differs, and the same-check lets a DIFF that answers a waiting one through.
 */
export interface KbfV2Prepared {
  /** The audit with model verdicts, or null when nothing of it can go out. */
  audit: PreparedModelAudit | null
  results: KbfV2ServiceResult[]
  dropped: DroppedRow[]
  reason: string | null
}

export async function prepareKbfV2(input: {
  suite: VerificationV2Suite
  self: string
  audit: PreparedModelAudit
  sameCheck?: (modelHash: string, candidates: readonly SameCheckCandidate[]) => Promise<Array<SameCheckDecision | null>>
}): Promise<KbfV2Prepared> {
  const { suite, self, audit } = input
  const none = (reason: string): KbfV2Prepared => ({ audit: null, results: [], dropped: [], reason })
  const epoch = await suite.registry.currentEpoch()
  if (audit.expectedEpoch !== epoch) return none(`KBF V2 takes only the current epoch (${epoch}); this audit is of epoch ${audit.expectedEpoch}`)
  if (!await suite.auditorRegistry.canActAt(self, epoch, AUDITOR_ROLE.KBF)) return none(`${self} has no KBF role in epoch ${epoch}`)
  const payout = await suite.auditorRegistry.payoutOfAt(self, epoch)
  const rows = audit.evidence.results
  const own = await selfOwnedAgents(suite, rows.map((row) => BigInt(row.agentId)), self, payout)
  const dropped: DroppedRow[] = []
  const kept: Array<{ row: (typeof rows)[number]; value: number; candidate: SameCheckCandidate }> = []
  for (const row of rows) {
    const agentId = BigInt(row.agentId)
    const drop = (reason: string) => dropped.push({ agentId, serviceHash: row.serviceHash, reason })
    if (own.has(agentId)) { drop('the agent is owned by this auditor or its payout address'); continue }
    const readings = audit.readings?.[resultTimeKey(agentId, row.serviceHash)]
    if (!readings) { drop('no readings for this result'); continue }
    const model = projectModel(readings)
    const round = await suite.kbf.reportRound(agentId, row.serviceHash)
    const key = await suite.kbf.reportKey(epoch, agentId, row.serviceHash, audit.modelHash, round)
    if (await suite.kbf.reportOf(key, self) === model.value) { drop(`already reported ${model.verdict} this round`); continue }
    kept.push({ row, value: model.value, candidate: sameCheckCandidate(row, model.value, model.flaggedBy, model.passedBy) })
  }
  if (input.sameCheck && kept.length > 0) {
    const decisions = await input.sameCheck(audit.modelHash, kept.map((entry) => entry.candidate))
    for (let index = kept.length - 1; index >= 0; index -= 1) {
      const reason = sameCheckDrop(decisions[index])
      if (reason) {
        dropped.push({ agentId: BigInt(kept[index]!.row.agentId), serviceHash: kept[index]!.row.serviceHash, reason })
        kept.splice(index, 1)
      }
    }
  }
  const results = sortRows(kept.map(({ row, value }) => ({ agentId: BigInt(row.agentId), serviceHash: row.serviceHash, verdict: value as KbfV2ServiceResult['verdict'] })))
  if (results.length === 0) return { audit: null, results, dropped, reason: 'no model result left to send' }
  return {
    audit: { ...audit, results: results.map((result) => ({ ...result, verdict: result.verdict })) },
    results, dropped, reason: null,
  }
}

/** Simulates, then sends, one KBF V2 audit; the send loop (`sendModelAudits`) calls it with the evidence's URI. */
export async function sendKbfV2(input: {
  suite: VerificationV2Suite
  signer: AbstractSigner
  audit: PreparedModelAudit
  evidenceUri: string
}): Promise<{ transactionHash: string; blockNumber: number | null }> {
  const { suite, audit } = input
  const submit = {
    expectedEpoch: audit.expectedEpoch,
    modelHash: audit.modelHash,
    evidenceHash: audit.evidenceHash,
    evidenceUri: input.evidenceUri,
    results: audit.results.map((result) => ({ agentId: result.agentId, serviceHash: result.serviceHash, verdict: Number(result.verdict) as KbfV2ServiceResult['verdict'] })),
  }
  try {
    await suite.kbf.simulateSubmit(await input.signer.getAddress(), submit)
  } catch (error) {
    throw new Error(`KBF V2 submitModelAudit would revert: ${revertReason(error, (e) => suite.kbf.errorName(e))}`)
  }
  const sent = await suite.kbf.submitModelAudit(input.signer, submit)
  return { transactionHash: sent.hash, blockNumber: sent.blockNumber }
}

/** Checks right before a send: the epoch has not moved and the role still holds. */
export async function recheckKbfV2(suite: VerificationV2Suite, self: string, audit: PreparedModelAudit): Promise<string | null> {
  const epoch = await suite.registry.currentEpoch()
  if (epoch !== audit.expectedEpoch) return `the epoch moved on to ${epoch}`
  if (!await suite.auditorRegistry.canActAt(self, epoch, AUDITOR_ROLE.KBF)) return 'this auditor lost its KBF role'
  return null
}

export function kbfV2Outcome(prepared: KbfV2Prepared, model: string): PublishOutcome {
  return prepared.audit
    ? outcome('sent', `${model}: ${prepared.results.length} KBF V2 result(s) ready`)
    : outcome('skipped', `${model}: ${prepared.reason ?? 'nothing to send'}`)
}

export { KBF_V2_VERDICT }
