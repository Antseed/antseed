import { ZeroAddress, type AbstractSigner } from 'ethers'
import { AUDITOR_ROLE, VERIFIER_VERDICT, type KbfV2ServiceResult, type VerificationV2Suite } from '@antseed/node/payments'
import { checkLabel, type AuditCheckId } from '../audit-checks.js'
import { failureBlame } from '../failure-blame.js'
import { resultTimeKey, selectOneSamePerSeller, type ModelAuditSellerResultV1, type PreparedModelAudit } from '../model-audit.js'
import { MODEL_CHECK_BITS, modelCheckFlag, projectModel, type ModelProjection } from './projection.js'
import { revertReason } from './outcome.js'
import {
  guardRows, pruneAuditToKept, recheckRows, rowAuditedAt, sameCheckCandidate, selfOwnedAgents, sortRows,
  type DroppedRow, type GuardedRow, type ModuleGuards, type RecheckInput,
} from './v2-common.js'

/**
 * The KBF V2 audit of one prepared model audit: each seller's model verdict alone (`projectModel`), for the current
 * epoch only. A DIFF names the checks of the model tests that flagged it. Rows go out only when this auditor holds the
 * KBF role now, the agent is not its own or its payout's, the report of its payout address this round (verdict or checks)
 * differs, and the guards (`guardRows`) let it through. At most one SAME per seller goes out, and a DIFF only when its
 * evidence is published (`allowDiff`). The evidence holds exactly the rows sent, and a row that answers a waiting DIFF
 * names it there (`pruneAuditToKept`).
 */
export interface KbfV2Prepared {
  /** The audit with model verdicts, or null when nothing of it can go out. */
  audit: PreparedModelAudit | null
  results: KbfV2ServiceResult[]
  dropped: DroppedRow[]
  reason: string | null
  /** Nothing can go out because the epoch moved on: its results are lost. */
  closed?: true
  /** Nothing can go out because this auditor lacks `ROLE_KBF` in the current epoch. */
  noRole?: true
}

export async function prepareKbfV2(input: {
  suite: VerificationV2Suite
  self: string
  audit: PreparedModelAudit
  /** False when the evidence is not published: a DIFF is then held, since no confirmer could read it. Default true. */
  allowDiff?: boolean
} & Partial<ModuleGuards>): Promise<KbfV2Prepared> {
  const { suite, self, audit } = input
  const none = (reason: string): KbfV2Prepared => ({ audit: null, results: [], dropped: [], reason })
  const epoch = await suite.registry.currentEpoch()
  if (audit.expectedEpoch !== epoch) {
    return { ...none(`KBF V2 takes only the current epoch (${epoch}); this audit is of epoch ${audit.expectedEpoch}`), closed: true }
  }
  if (!await suite.auditorRegistry.canActAt(self, epoch, AUDITOR_ROLE.KBF)) {
    return { ...none(`${self} has no KBF role in epoch ${epoch}`), noRole: true }
  }
  const payoutAt = await suite.auditorRegistry.payoutOfAt(self, epoch)
  const payout = payoutAt === ZeroAddress ? self : payoutAt
  const rows = audit.evidence.results
  const own = await selfOwnedAgents(suite, rows.map((row) => BigInt(row.agentId)), self, payout)
  const dropped: DroppedRow[] = []
  const drop = (row: ModelAuditSellerResultV1, reason: string, code: string, held = false) => dropped.push({
    agentId: BigInt(row.agentId), serviceHash: row.serviceHash, reason, code, ...(held ? { held: true as const } : {}),
  })
  const projected: Array<{ row: ModelAuditSellerResultV1; agentId: bigint; model: ModelProjection }> = []
  for (const row of rows) {
    const agentId = BigInt(row.agentId)
    if (own.has(agentId)) { drop(row, 'the agent is owned by this auditor or its payout address', 'self-audit'); continue }
    const readings = audit.readings?.[resultTimeKey(agentId, row.serviceHash)]
    if (!readings) { drop(row, 'no readings for this result', 'no-readings'); continue }
    const model = projectModel(readings)
    if (model.value === VERIFIER_VERDICT.UNDETERMINED && failureBlame(row.outcomeReason) === 'auditor') {
      drop(row, `UNDETERMINED caused by this auditor (${row.outcomeReason?.summary ?? 'audit failed'}), so it is not submitted`, 'auditor-caused-undetermined')
      continue
    }
    projected.push({ row, agentId, model })
  }
  // One SAME per seller by the model's verdict: `prepareModelAudits` chose it by every test's, so a service another test
  // flagged can still be a SAME here. Prefer an eligible confirmation over ordinary SAME rows (matching `model-audit.ts`)
  // before anything on chain is read, so the same service wins across preparation and publishing.
  const projectedSames = projected.filter(({ model }) => model.value === VERIFIER_VERDICT.SAME)
  const sameCountByAgent = new Map<bigint, number>()
  for (const { agentId } of projectedSames) sameCountByAgent.set(agentId, (sameCountByAgent.get(agentId) ?? 0) + 1)
  const preferredSameKeys = new Set<string>()
  const multiSameEntries = projectedSames.filter(({ agentId }) => (sameCountByAgent.get(agentId) ?? 0) > 1)
  if (multiSameEntries.length > 0 && input.sameCheck) {
    const sameDecisions = await input.sameCheck(
      audit.modelHash,
      multiSameEntries.map(({ row, model }) => sameCheckCandidate(row, model.value, model.flaggedBy, model.passedBy)),
    )
    for (const [index, entry] of multiSameEntries.entries()) {
      const decision = sameDecisions[index]
      if (decision?.kind === 'send' && Boolean(decision.confirmation)) {
        preferredSameKeys.add(resultTimeKey(entry.agentId, entry.row.serviceHash))
      }
    }
  } else {
    for (const { row, agentId } of projectedSames) {
      if (row.confirmation) preferredSameKeys.add(resultTimeKey(agentId, row.serviceHash))
    }
  }
  const sameOf = selectOneSamePerSeller(
    projectedSames.map(({ row, agentId }) => ({
      agentId,
      serviceHash: row.serviceHash,
      service: row.service,
      preferred: preferredSameKeys.has(resultTimeKey(agentId, row.serviceHash)),
    })),
  )
  const ready: GuardedRow[] = []
  for (const { row, agentId, model } of projected) {
    const same = sameOf.get(agentId)
    if (model.value === VERIFIER_VERDICT.SAME && same && same.serviceHash !== row.serviceHash) {
      drop(row, `seller already verified for this model via ${same.service}; the bonus counts once per model`, 'one-same-per-seller')
      continue
    }
    if (model.value === VERIFIER_VERDICT.SAME) {
      // Never clear a live DIFF with a SAME confirmation that did not pass every check in the recorded DIFF mask
      // (e.g. a randomness-only confirmation passing while a questions DIFF is live on-chain).
      const live = await suite.kbf.serviceStatus(agentId, row.serviceHash)
      if (live.verdict === VERIFIER_VERDICT.DIFF && epoch < live.validUntilEpoch && live.diffChecks !== 0) {
        const passedFlags = model.passedBy.reduce((mask, check) => mask | modelCheckFlag(check), 0)
        if ((live.diffChecks & ~passedFlags) !== 0) {
          drop(row, 'a live DIFF stands on-chain, and this audit did not pass every check in its DIFF mask', 'live-diff-check-not-cleared')
          continue
        }
      }
    }
    const round = await suite.kbf.reportRound(agentId, row.serviceHash)
    const key = await suite.kbf.reportKey(epoch, agentId, row.serviceHash, audit.modelHash, round)
    // The contract keeps one report per payout address, whichever of the operator's keys sent it.
    if (await suite.kbf.reportOf(key, payout) === model.value && await suite.kbf.reportChecksOf(key, payout) === model.checks) {
      drop(row, `already reported ${model.verdict} this round`, 'already-on-chain')
      continue
    }
    ready.push({
      agentId, serviceHash: row.serviceHash, verdict: model.value, flags: model.checks, auditedAt: rowAuditedAt(audit, row),
      candidate: sameCheckCandidate(row, model.value, model.flaggedBy, model.passedBy),
      // Without a same-check to decide it again, the row keeps the confirmation its preparation stored.
      ...(!input.sameCheck && row.confirmation ? { confirmation: row.confirmation } : {}),
    })
  }
  const guarded = await guardRows(audit.modelHash, ready, input)
  dropped.push(...guarded.dropped)
  const kept = input.allowDiff === false
    ? guarded.kept.filter((entry) => {
      if (entry.verdict !== VERIFIER_VERDICT.DIFF) return true
      dropped.push({
        agentId: entry.agentId, serviceHash: entry.serviceHash,
        reason: 'DIFF requires IPFS publication (--no-publish-ipfs)', code: 'unpublished-diff', held: true,
      })
      return false
    })
    : guarded.kept
  const results = sortRows(kept.map(({ agentId, serviceHash, verdict, flags }) => ({
    agentId, serviceHash, verdict: verdict as KbfV2ServiceResult['verdict'], checks: flags,
  })))
  if (results.length === 0) return { audit: null, results, dropped, reason: 'no model result left to send' }
  return {
    audit: {
      ...pruneAuditToKept(audit, kept),
      results: results.map((result) => ({ agentId: result.agentId, serviceHash: result.serviceHash, verdict: result.verdict })),
    },
    results, dropped, reason: null,
  }
}

/**
 * Simulates, then sends, one KBF V2 audit with the rows and checks `prepareKbfV2` decided; the send loop
 * (`sendModelAudits`) calls it with the evidence's URI.
 */
export async function sendKbfV2(input: {
  suite: VerificationV2Suite
  signer: AbstractSigner
  audit: PreparedModelAudit
  results: readonly KbfV2ServiceResult[]
  evidenceUri: string
}): Promise<{ transactionHash: string; blockNumber: number | null }> {
  const { suite, audit } = input
  const submit = {
    expectedEpoch: audit.expectedEpoch,
    modelHash: audit.modelHash,
    evidenceHash: audit.evidenceHash,
    evidenceUri: input.evidenceUri,
    results: input.results,
  }
  try {
    await suite.kbf.simulateSubmit(await input.signer.getAddress(), submit)
  } catch (error) {
    throw new Error(`KBF V2 submitModelAudit would revert: ${revertReason(error, (e) => suite.kbf.errorName(e))}`)
  }
  const sent = await suite.kbf.submitModelAudit(input.signer, submit)
  return { transactionHash: sent.hash, blockNumber: sent.blockNumber }
}

/**
 * Checks right before a send: the epoch has not moved, the role still holds, and every row still goes out as it was
 * prepared on the reports read now (`recheckRows`).
 */
export async function recheckKbfV2(
  suite: VerificationV2Suite, self: string, audit: PreparedModelAudit, again: RecheckInput<KbfV2ServiceResult> & { allowDiff?: boolean },
): Promise<string | null> {
  const epoch = await suite.registry.currentEpoch()
  if (epoch !== audit.expectedEpoch) return `the epoch moved on to ${epoch}`
  if (!await suite.auditorRegistry.canActAt(self, epoch, AUDITOR_ROLE.KBF)) return 'this auditor lost its KBF role'
  const rowsOf = (results: readonly KbfV2ServiceResult[]) => results.map((result) => ({ ...result, flags: result.checks }))
  return recheckRows(audit, rowsOf(again.results), async () => {
    const now = await prepareKbfV2({
      suite, self, audit: again.original, ...(again.allowDiff === undefined ? {} : { allowDiff: again.allowDiff }), ...await again.guards(),
    })
    return { ...now, rows: rowsOf(now.results) }
  })
}

/** One line per check the contract takes, with the test behind it, for `verifier v2-status`. */
export function describeModelChecks(): string[] {
  return Object.entries(MODEL_CHECK_BITS).map(([test, bit]) => `bit ${bit}: ${checkLabel(test as AuditCheckId)} (${test})`)
}
