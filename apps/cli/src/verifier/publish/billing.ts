import type { AbstractSigner } from 'ethers'
import { canonicalHashBytes32 } from '@antseed/fingerprints'
import {
  AUDITOR_ROLE, BILLING_CHECK_BITS, BILLING_VERDICT, type BillingServiceResult, type VerificationV2Suite,
} from '@antseed/node/payments'
import { resultTimeKey, type PreparedModelAudit } from '../model-audit.js'
import type { SameCheckCandidate, SameCheckDecision } from '../same-check.js'
import type { ExcessivePriceRecordV1 } from '../methods/excessive-price/excessive-price.js'
import { projectBilling, describeBits } from './projection.js'
import { revertReason } from './outcome.js'
import { sameCheckCandidate, sameCheckDrop, selfOwnedAgents, sortRows, type DroppedRow } from './v2-common.js'

/**
 * The billing audit of one prepared model audit: each seller's billing flags alone (`projectBilling`), for the audited
 * epoch while its window is open (the epoch itself, or its grace window). The evidence is the same document the KBF V2
 * audit names, with the excessive-price records of the model attached (`attachExcessivePrice`).
 */
export interface BillingPrepared {
  audit: PreparedModelAudit | null
  results: BillingServiceResult[]
  /** Each result's reason, by `resultTimeKey`. */
  reasons: Record<string, string>
  dropped: DroppedRow[]
  reason: string | null
}

/**
 * The audit with the model's excessive-price records in its evidence, and the evidence hash again. Only records of
 * this model and epoch whose outcome decided something (flag or pass) are attached; an audit without any is returned
 * unchanged, so its hash stays the one M003 would send.
 */
export function attachExcessivePrice(audit: PreparedModelAudit, records: readonly ExcessivePriceRecordV1[]): PreparedModelAudit {
  const own = records.filter((record) => record.model.trim().toLowerCase() === audit.model.trim().toLowerCase()
    && record.epoch === audit.evidence.epoch && (record.outcome === 'flag' || record.outcome === 'pass'))
  if (own.length === 0 || audit.evidence.part !== 1) return audit
  const sorted = [...own].sort((a, b) => (BigInt(a.agentId) === BigInt(b.agentId)
    ? a.serviceHash.localeCompare(b.serviceHash)
    : BigInt(a.agentId) < BigInt(b.agentId) ? -1 : 1))
  const evidence = { ...audit.evidence, excessivePrice: sorted }
  return { ...audit, evidence, evidenceHash: canonicalHashBytes32(evidence) }
}

export async function prepareBilling(input: {
  suite: VerificationV2Suite
  self: string
  audit: PreparedModelAudit
  sameCheck?: (modelHash: string, candidates: readonly SameCheckCandidate[]) => Promise<Array<SameCheckDecision | null>>
}): Promise<BillingPrepared> {
  const { suite, self, audit } = input
  const none = (reason: string): BillingPrepared => ({ audit: null, results: [], reasons: {}, dropped: [], reason })
  const epoch = audit.expectedEpoch
  if (!await suite.registry.isAuditWindowOpen(epoch)) return none(`the billing audit window of epoch ${epoch} is closed`)
  if (!await suite.auditorRegistry.canActAt(self, epoch, AUDITOR_ROLE.BILLING)) return none(`${self} has no billing role in epoch ${epoch}`)
  const [payout, severities] = await Promise.all([suite.auditorRegistry.payoutOfAt(self, epoch), suite.billing.checkSeverities()])
  // One row per audited seller, plus each excessive-price record of a seller the audit skipped (priced above the cap).
  const rows = audit.evidence.results.map((row) => ({ row, agentId: BigInt(row.agentId), serviceHash: row.serviceHash }))
  const excessive = new Map((audit.evidence.excessivePrice ?? []).map((record) => [resultTimeKey(record.agentId, record.serviceHash), record]))
  const audited = new Set(rows.map((entry) => resultTimeKey(entry.agentId, entry.serviceHash)))
  const priceOnly = [...excessive.values()].filter((record) => !audited.has(resultTimeKey(record.agentId, record.serviceHash)))
  const own = await selfOwnedAgents(suite, [...rows.map((entry) => entry.agentId), ...priceOnly.map((record) => BigInt(record.agentId))], self, payout)

  const dropped: DroppedRow[] = []
  const reasons: Record<string, string> = {}
  const kept: Array<{ agentId: bigint; serviceHash: string; verdict: number; flags: number; candidate: SameCheckCandidate | null }> = []
  const consider = async (agentId: bigint, serviceHash: string, projection: ReturnType<typeof projectBilling>, candidate: SameCheckCandidate | null) => {
    const drop = (reason: string) => dropped.push({ agentId, serviceHash, reason })
    if (own.has(agentId)) return drop('the agent is owned by this auditor or its payout address')
    if (projection.verdict === null) return drop(projection.reason)
    const round = await suite.billing.reportRoundAt(epoch, agentId, serviceHash)
    const key = await suite.billing.reportKey(epoch, agentId, serviceHash, audit.modelHash, round)
    const previous = await suite.billing.reportOf(key, self)
    if (previous.verdict === projection.verdict && previous.faultFlags === projection.flags) return drop('already reported this round')
    reasons[resultTimeKey(agentId, serviceHash)] = projection.reason
    kept.push({ agentId, serviceHash, verdict: projection.verdict, flags: projection.flags, candidate })
  }
  for (const { row, agentId, serviceHash } of rows) {
    const readings = audit.readings?.[resultTimeKey(agentId, serviceHash)]
    if (!readings) { dropped.push({ agentId, serviceHash, reason: 'no readings for this result' }); continue }
    const projection = projectBilling({
      readings: readings.readings, billing: readings.billing, excessive: excessive.get(resultTimeKey(agentId, serviceHash)) ?? null, severities,
    })
    const billingReadings = readings.readings.filter((reading) => reading.subject === 'billing')
    const candidate = projection.verdict === null ? null : sameCheckCandidate(
      row, projection.verdict === BILLING_VERDICT.FAULT ? 2 : projection.verdict,
      billingReadings.filter((reading) => reading.outcome === 'flag').map((reading) => reading.check),
      billingReadings.filter((reading) => reading.outcome === 'pass').map((reading) => reading.check),
    )
    await consider(agentId, serviceHash, projection, candidate)
  }
  for (const record of priceOnly) {
    // Judged on public data alone (a signed offer, settlement events, a reference price): nothing for a same-check.
    await consider(BigInt(record.agentId), record.serviceHash, projectBilling({ excessive: record, severities }), null)
  }
  if (input.sameCheck) {
    const checked = kept.filter((entry) => entry.candidate !== null && entry.flags !== 0 && entry.verdict === BILLING_VERDICT.FAULT)
    if (checked.length > 0) {
      const decisions = await input.sameCheck(audit.modelHash, checked.map((entry) => entry.candidate!))
      checked.forEach((entry, index) => {
        const reason = sameCheckDrop(decisions[index])
        if (!reason) return
        dropped.push({ agentId: entry.agentId, serviceHash: entry.serviceHash, reason })
        kept.splice(kept.indexOf(entry), 1)
      })
    }
  }
  const results = sortRows(kept.map(({ agentId, serviceHash, verdict, flags }) => ({
    agentId, serviceHash, verdict: verdict as BillingServiceResult['verdict'], faultFlags: flags,
  })))
  if (results.length === 0) return { audit: null, results, reasons, dropped, reason: 'no billing result left to send' }
  return {
    audit: { ...audit, results: results.map((result) => ({ agentId: result.agentId, serviceHash: result.serviceHash, verdict: result.verdict as never })) },
    results, reasons, dropped, reason: null,
  }
}

/** Simulates, then sends, one billing audit with the flags `prepareBilling` decided. */
export async function sendBilling(input: {
  suite: VerificationV2Suite
  signer: AbstractSigner
  audit: PreparedModelAudit
  results: readonly BillingServiceResult[]
  evidenceUri: string
}): Promise<{ transactionHash: string; blockNumber: number | null }> {
  const { suite, audit } = input
  const submit = {
    auditedEpoch: audit.expectedEpoch,
    modelHash: audit.modelHash,
    evidenceHash: audit.evidenceHash,
    evidenceUri: input.evidenceUri,
    results: input.results,
  }
  try {
    await suite.billing.simulateSubmit(await input.signer.getAddress(), submit)
  } catch (error) {
    throw new Error(`submitBillingAudit would revert: ${revertReason(error, (e) => suite.billing.errorName(e))}`)
  }
  const sent = await suite.billing.submitBillingAudit(input.signer, submit)
  return { transactionHash: sent.hash, blockNumber: sent.blockNumber }
}

/** Checks right before a send: the window is still open and the role still holds at the audited epoch. */
export async function recheckBilling(suite: VerificationV2Suite, self: string, audit: PreparedModelAudit): Promise<string | null> {
  if (!await suite.registry.isAuditWindowOpen(audit.expectedEpoch)) return `the billing audit window of epoch ${audit.expectedEpoch} closed`
  if (!await suite.auditorRegistry.canActAt(self, audit.expectedEpoch, AUDITOR_ROLE.BILLING)) return 'this auditor lost its billing role'
  return null
}

/** One line per bit of the contract's severities, for `verifier status`. */
export async function describeSeverities(suite: VerificationV2Suite): Promise<string[]> {
  const severities = await suite.billing.checkSeverities()
  return BILLING_CHECK_BITS.map((bit) => `${describeBits(1 << bit)}: ${severities[bit]}`)
}
