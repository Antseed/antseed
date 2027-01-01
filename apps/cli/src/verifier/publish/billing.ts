import type { AbstractSigner } from 'ethers'
import {
  AUDITOR_ROLE, INTEGRITY_CHECK_BITS, INTEGRITY_VERDICT, integrityCheckLabel,
  type IntegrityAuditsClient, type IntegrityServiceResult, type VerificationV2Suite,
} from '@antseed/node/payments'
import { resultTimeKey, type ModelAuditSellerResultV1, type PreparedModelAudit } from '../model-audit.js'
import { ownAgents } from '../own-agents.js'
import { revertReason } from './outcome.js'
import { BILLING_BIT_SOURCES, billingCheckFlags, describeBits, projectBilling } from './projection.js'
import {
  guardRows, pruneAuditToKept, recheckRows, rowAuditedAt, sameCheckCandidate, sortRows,
  type DroppedRow, type GuardedRow, type ModuleGuards, type RecheckInput,
} from './v2-common.js'

/**
 * The billing audit of one prepared model audit: each seller's billing flags alone (`projectBilling`), for the current
 * epoch only, as for KBF V2. Rows go out only when this auditor holds the integrity role now, the agent is not its own
 * (`isOwnAgent`), the report of its payout address this round (verdict or flags) differs, and the guards (`guardRows`) let
 * it through. A FAULT goes out only when its evidence is published (`allowFault`). The evidence holds exactly the rows
 * sent (`pruneAuditToKept`).
 */
export interface BillingPrepared {
  /** The audit with billing verdicts, or null when nothing of it can go out. */
  audit: PreparedModelAudit | null
  results: IntegrityServiceResult[]
  /** The sent FAULTs (`resultTimeKey`) that need no second auditor (`BillingProjection.provenAlone`). */
  provenAlone: ReadonlySet<string>
  /** Why each sent row has its verdict, by `resultTimeKey`. */
  reasons: Record<string, string>
  dropped: DroppedRow[]
  reason: string | null
  /** Nothing can go out because the epoch moved on: its results are lost. */
  closed?: true
}

/** The billing audits of `suite`; throws when they are not configured. */
function billingOf(suite: VerificationV2Suite): IntegrityAuditsClient {
  if (!suite.integrity) throw new Error('the billing audits are not configured (payments.crypto.integrityAuditsAddress)')
  return suite.integrity
}

export async function prepareBilling(input: {
  suite: VerificationV2Suite
  self: string
  audit: PreparedModelAudit
  /** False when the evidence is not published: a FAULT is then held, since no confirmer could read it. Default true. */
  allowFault?: boolean
} & Partial<ModuleGuards>): Promise<BillingPrepared> {
  const { suite, self, audit } = input
  const none = (reason: string): BillingPrepared => ({ audit: null, results: [], provenAlone: new Set(), reasons: {}, dropped: [], reason })
  if (!suite.integrity) return none('the billing audits are not configured')
  const { integrity: billing, auditorRegistry } = suite
  const epoch = await suite.registry.currentEpoch()
  if (audit.expectedEpoch !== epoch) {
    return { ...none(`the billing audits take only the current epoch (${epoch}); this audit is of epoch ${audit.expectedEpoch}`), closed: true }
  }
  if (!await auditorRegistry.canActAt(self, epoch, AUDITOR_ROLE.INTEGRITY)) return none(`${self} has no integrity role in epoch ${epoch}`)
  const [payout, checks] = await Promise.all([auditorRegistry.payoutOfAt(self, epoch), billing.checkConfigs()])
  const rows = audit.evidence.results
  const own = await ownAgents(suite, epoch, rows.map((row) => BigInt(row.agentId)), self, payout)

  const dropped: DroppedRow[] = []
  const drop = (row: ModelAuditSellerResultV1, reason: string, code: string) => dropped.push({
    agentId: BigInt(row.agentId), serviceHash: row.serviceHash, reason, code,
  })
  const reasons: Record<string, string> = {}
  const ready: GuardedRow[] = []
  for (const row of rows) {
    const agentId = BigInt(row.agentId)
    if (own.has(agentId)) { drop(row, 'the agent is owned by this auditor, its payout address or another key with that payout address', 'self-audit'); continue }
    const readings = audit.readings?.[resultTimeKey(agentId, row.serviceHash)]
    if (!readings) { drop(row, 'no readings for this result', 'no-readings'); continue }
    const projection = projectBilling({ readings: readings.readings, billing: readings.billing, confirming: readings.confirming, checks })
    if (projection.verdict === null) { drop(row, projection.reason, 'no-billing-test'); continue }
    if (projection.verdict === INTEGRITY_VERDICT.CLEAN) {
      // The contract clears a live FAULT of an earlier round with every check it names, whatever these tests judged.
      const live = await billing.serviceStatus(agentId, row.serviceHash)
      const open = live.verdict === INTEGRITY_VERDICT.FAULT && epoch < live.validUntilEpoch ? live.faultFlags & projection.unjudged : 0
      if (open !== 0) {
        drop(row, `this audit could not judge what the live FAULT is about (${describeBits(open)}), so its CLEAN is not sent and the FAULT stands`, 'live-fault-unjudged')
        continue
      }
    }
    const round = await billing.reportRound(agentId, row.serviceHash)
    const key = await billing.reportKey(epoch, agentId, row.serviceHash, audit.modelHash, round)
    // The contract keeps one report per payout address, whichever of the operator's keys sent it.
    const previous = await billing.reportOf(key, payout)
    if (previous.verdict === projection.verdict && previous.faultFlags === projection.flags) {
      drop(row, 'already reported this round', 'already-on-chain')
      continue
    }
    reasons[resultTimeKey(agentId, row.serviceHash)] = projection.reason
    ready.push({
      agentId, serviceHash: row.serviceHash, verdict: projection.verdict, flags: projection.flags, auditedAt: rowAuditedAt(audit, row),
      candidate: {
        ...sameCheckCandidate(row, projection.verdict, projection, billingCheckFlags),
        faultFlags: projection.fault, unjudgedFlags: projection.unjudged, provenAlone: projection.provenAlone,
      },
      // Without a same-check to decide it again, the row keeps the confirmation its preparation stored.
      ...(!input.sameCheck && row.confirmation ? { confirmation: row.confirmation } : {}),
    })
  }
  const guarded = await guardRows(audit.modelHash, ready, input)
  dropped.push(...guarded.dropped)
  const kept = input.allowFault === false
    ? guarded.kept.filter((entry) => {
      if (entry.verdict !== INTEGRITY_VERDICT.FAULT) return true
      dropped.push({
        agentId: entry.agentId, serviceHash: entry.serviceHash,
        reason: 'a billing FAULT requires IPFS publication (--no-publish-ipfs)', code: 'unpublished-fault', held: true,
      })
      return false
    })
    : guarded.kept
  const results = sortRows(kept.map(({ agentId, serviceHash, verdict, flags }): IntegrityServiceResult => ({
    agentId, serviceHash, verdict: verdict as IntegrityServiceResult['verdict'], faultFlags: flags,
  })))
  const provenAlone = new Set(kept.filter(({ candidate }) => candidate.provenAlone).map((row) => resultTimeKey(row.agentId, row.serviceHash)))
  if (results.length === 0) return { audit: null, results, provenAlone, reasons, dropped, reason: 'no billing result left to send' }
  return {
    audit: { ...pruneAuditToKept(audit, kept, 'billing'), results: verdictsOf(results) },
    results, provenAlone, reasons, dropped, reason: null,
  }
}

function verdictsOf(results: readonly IntegrityServiceResult[]): PreparedModelAudit['results'] {
  return results.map(({ agentId, serviceHash, verdict }) => ({ agentId, serviceHash, verdict }))
}

/** Simulates, then sends, one billing audit with the flags `prepareBilling` decided. */
export async function sendBilling(input: {
  suite: VerificationV2Suite
  signer: AbstractSigner
  audit: PreparedModelAudit
  results: readonly IntegrityServiceResult[]
  evidenceUri: string
}): Promise<{ transactionHash: string; blockNumber: number | null }> {
  const { audit } = input
  const billing = billingOf(input.suite)
  const auditor = await input.signer.getAddress()
  const audits = [{
    auditor,
    epoch: audit.expectedEpoch,
    modelHash: audit.modelHash,
    evidenceHash: audit.evidenceHash,
    evidenceUri: input.evidenceUri,
    serviceResults: sortRows(input.results),
    signature: '0x',
  }]
  try {
    await billing.simulateSubmit(auditor, audits)
  } catch (error) {
    throw new Error(`submitIntegrityAudits would revert: ${revertReason(error, (e) => billing.errorName(e))}`, { cause: error })
  }
  const sent = await billing.submitIntegrityAudits(input.signer, audits)
  return { transactionHash: sent.hash, blockNumber: sent.blockNumber }
}

/**
 * Checks right before a send: the epoch is still the current one, the role still holds, and every row still goes out as
 * it was prepared on the reports read now (`recheckRows`).
 */
export async function recheckBilling(
  suite: VerificationV2Suite, self: string, audit: PreparedModelAudit, again: RecheckInput<IntegrityServiceResult> & { allowFault?: boolean },
): Promise<string | null> {
  const epoch = await suite.registry.currentEpoch()
  if (epoch !== audit.expectedEpoch) return `the epoch moved on to ${epoch}`
  if (!await suite.auditorRegistry.canActAt(self, epoch, AUDITOR_ROLE.INTEGRITY)) return 'this auditor lost its integrity role'
  const rowsOf = (results: readonly IntegrityServiceResult[]) => results.map((result) => ({ ...result, flags: result.faultFlags }))
  return recheckRows(audit, rowsOf(again.results), async () => {
    const now = await prepareBilling({
      suite, self, audit: again.original, ...(again.allowFault === undefined ? {} : { allowFault: again.allowFault }), ...await again.guards(),
    })
    return { ...now, rows: rowsOf(now.results) }
  })
}

/** One line per check bit of the contract: its penalty, observe-only or disabled, the auditors it needs, and what raises it, for `verifier v2-status`. */
export async function describeChecks(suite: VerificationV2Suite): Promise<string[]> {
  const checks = await billingOf(suite).checkConfigs()
  return INTEGRITY_CHECK_BITS.map((bit) => `bit ${bit} ${describeBits(1 << bit)}: ${integrityCheckLabel(checks[bit])}${checks[bit]?.enabled ? `, ${checks[bit].requiredReports} auditor(s)` : ''} (${BILLING_BIT_SOURCES[bit]})`)
}
