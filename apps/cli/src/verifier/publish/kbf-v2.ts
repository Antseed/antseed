import type { AbstractSigner } from 'ethers'
import { AUDITOR_ROLE, KBF_V2_VERDICT, kbfV2CheckFlag, type KbfV2ServiceResult, type VerificationV2Suite } from '@antseed/node/payments'
import { checkLabel, type AuditCheckId } from '../audit-checks.js'
import { resultTimeKey, type PreparedModelAudit } from '../model-audit.js'
import { MODEL_CHECK_BITS, projectModel } from './projection.js'
import { outcome, revertReason, type PublishOutcome } from './outcome.js'
import {
  guardRows, recheckRows, rowAuditedAt, sameCheckCandidate, selfOwnedAgents, sortRows, withConfirmations,
  type DroppedRow, type GuardedRow, type ModuleGuards, type RecheckInput,
} from './v2-common.js'

/**
 * The KBF V2 audit of one prepared model audit: each seller's model verdict alone (`projectModel`), for the current
 * epoch only. A DIFF names the checks of the model tests that flagged it, and only checks enabled on chain; a test whose
 * check is disabled does not count. Rows go out only when this auditor holds the KBF role now, the agent is not its own
 * or its payout's, its report this round (verdict or checks) differs, and the guards (`guardRows`) let it through. A row
 * that answers a waiting DIFF names it in the evidence (`withConfirmations`).
 */
export interface KbfV2Prepared {
  /** The audit with model verdicts, or null when nothing of it can go out. */
  audit: PreparedModelAudit | null
  results: KbfV2ServiceResult[]
  dropped: DroppedRow[]
  reason: string | null
  /** Nothing can go out because the epoch moved on: its results are lost. */
  closed?: true
}

export async function prepareKbfV2(input: {
  suite: VerificationV2Suite
  self: string
  audit: PreparedModelAudit
} & Partial<ModuleGuards>): Promise<KbfV2Prepared> {
  const { suite, self, audit } = input
  const none = (reason: string): KbfV2Prepared => ({ audit: null, results: [], dropped: [], reason })
  const epoch = await suite.registry.currentEpoch()
  if (audit.expectedEpoch !== epoch) {
    return { ...none(`KBF V2 takes only the current epoch (${epoch}); this audit is of epoch ${audit.expectedEpoch}`), closed: true }
  }
  if (!await suite.auditorRegistry.canActAt(self, epoch, AUDITOR_ROLE.KBF)) return none(`${self} has no KBF role in epoch ${epoch}`)
  const payout = await suite.auditorRegistry.payoutOfAt(self, epoch)
  const enabledChecks = await suite.kbf.enabledChecks()
  const rows = audit.evidence.results
  const own = await selfOwnedAgents(suite, rows.map((row) => BigInt(row.agentId)), self, payout)
  const dropped: DroppedRow[] = []
  const ready: GuardedRow[] = []
  for (const row of rows) {
    const agentId = BigInt(row.agentId)
    const drop = (reason: string, code: string) => dropped.push({ agentId, serviceHash: row.serviceHash, reason, code })
    if (own.has(agentId)) { drop('the agent is owned by this auditor or its payout address', 'self-audit'); continue }
    const readings = audit.readings?.[resultTimeKey(agentId, row.serviceHash)]
    if (!readings) { drop('no readings for this result', 'no-readings'); continue }
    const model = projectModel(readings, enabledChecks)
    const round = await suite.kbf.reportRound(agentId, row.serviceHash)
    const key = await suite.kbf.reportKey(epoch, agentId, row.serviceHash, audit.modelHash, round)
    if (await suite.kbf.reportOf(key, self) === model.value && await suite.kbf.reportChecksOf(key, self) === model.checks) {
      drop(`already reported ${model.verdict} this round`, 'already-on-chain')
      continue
    }
    ready.push({
      agentId, serviceHash: row.serviceHash, verdict: model.value, flags: model.checks, auditedAt: rowAuditedAt(audit, row),
      candidate: sameCheckCandidate(row, model.value, model.flaggedBy, model.passedBy),
    })
  }
  const guarded = await guardRows(audit.modelHash, ready, input)
  dropped.push(...guarded.dropped)
  const results = sortRows(guarded.kept.map(({ agentId, serviceHash, verdict, flags }) => ({
    agentId, serviceHash, verdict: verdict as KbfV2ServiceResult['verdict'], checks: flags,
  })))
  if (results.length === 0) return { audit: null, results, dropped, reason: 'no model result left to send' }
  return {
    audit: {
      ...withConfirmations(audit, guarded.kept),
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
  suite: VerificationV2Suite, self: string, audit: PreparedModelAudit, again: RecheckInput<KbfV2ServiceResult>,
): Promise<string | null> {
  const epoch = await suite.registry.currentEpoch()
  if (epoch !== audit.expectedEpoch) return `the epoch moved on to ${epoch}`
  if (!await suite.auditorRegistry.canActAt(self, epoch, AUDITOR_ROLE.KBF)) return 'this auditor lost its KBF role'
  const rowsOf = (results: readonly KbfV2ServiceResult[]) => results.map((result) => ({ ...result, flags: result.checks }))
  return recheckRows(audit, rowsOf(again.results), async () => {
    const now = await prepareKbfV2({ suite, self, audit: again.original, ...await again.guards() })
    return { ...now, rows: rowsOf(now.results) }
  })
}

export function kbfV2Outcome(prepared: KbfV2Prepared, model: string): PublishOutcome {
  return prepared.audit
    ? outcome('sent', `${model}: ${prepared.results.length} KBF V2 result(s) ready`)
    : outcome('skipped', `${model}: ${prepared.reason ?? 'nothing to send'}`)
}

/** One line per model check this verifier runs, on or off, then one per other check the contract has on, for `verifier v2-status`. */
export async function describeModelChecks(suite: VerificationV2Suite): Promise<string[]> {
  const enabled = await suite.kbf.enabledChecks()
  const known = Object.entries(MODEL_CHECK_BITS).map(([test, bit]) => (
    `bit ${bit} ${checkLabel(test as AuditCheckId)} (${test}): ${(enabled & kbfV2CheckFlag(bit!)) !== 0 ? 'on' : 'off'}`
  ))
  // A bit the contract turned on that no test here maps to: this verifier never flags it, so say so.
  const mapped = new Set<number>(Object.values(MODEL_CHECK_BITS))
  const other: string[] = []
  for (let bit = 0; bit < 16; bit += 1) {
    if (!mapped.has(bit) && (enabled & (1 << bit)) !== 0) other.push(`bit ${bit}: on, no test in this verifier yet`)
  }
  return [...known, ...other]
}

export { KBF_V2_VERDICT }
