import { getAddress, type AbstractSigner } from 'ethers'
import { canonicalHashBytes32 } from '@antseed/fingerprints'
import {
  AUDITOR_ROLE, BILLING_CHECK, BILLING_CHECK_BITS, BILLING_MAX_RESULTS, BILLING_VERDICT, VERIFIER_VERDICT,
  billingCheckLabel, billingCheckMode, billingFlag, modelHash,
  type BillingServiceResult, type VerificationV2Suite,
} from '@antseed/node/payments'
import { KBF_VERIFY_OPTIONS, modelAuditEvidencePath, resultTimeKey, type ModelAuditEvidenceV1, type PreparedModelAudit } from '../model-audit.js'
import type { ReportEvent } from '../pending-confirmations.js'
import type { SameCheckCandidate } from '../same-check.js'
import type { ExcessivePriceRecordV1 } from '../methods/excessive-price/excessive-price.js'
import { projectBilling, describeBits } from './projection.js'
import { revertReason } from './outcome.js'
import {
  guardRows, recheckRows, rowAuditedAt, sameCheckCandidate, selfOwnedAgents, sortRows, withConfirmations,
  type DroppedRow, type GuardedRow, type ModuleGuards, type RecheckInput,
} from './v2-common.js'

/** The check bit judged on public data (a signed offer, settlement events, a reference price), not on an audit. */
export const EXCESSIVE_PRICE_BIT = billingFlag(BILLING_CHECK.EXCESSIVE_PRICE)

/**
 * Billing reports as the probe-based same-check and the third-opinion rule read them: a billing FAULT carrying only non-probe
 * flags (`EXCESSIVE_PRICE` bit 4 and/or observe-only bits) has no probe-based seller result to match against in
 * `same-check.ts`, so it is downgraded from DIFF to UNDETERMINED while staying in chronological order (so a later
 * non-probe report still supersedes an earlier probe-based fault from the same auditor).
 */
export function probeBillingEvents(events: readonly ReportEvent[]): ReportEvent[] {
  return events.map((event) => (
    event.verdict === VERIFIER_VERDICT.DIFF && ((event.checkFlags ?? 0) & ~EXCESSIVE_PRICE_BIT) === 0
      ? { ...event, verdict: VERIFIER_VERDICT.UNDETERMINED }
      : event
  ))
}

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
  /** Sent rows whose tests' flags wait for a later submit: only their excessive-price flag goes out now. */
  heldFlags: string[]
  dropped: DroppedRow[]
  reason: string | null
  /** Nothing can go out because the epoch's audit window closed: its results are lost. */
  closed?: true
}

const keyOf = (agentId: string | bigint, serviceHash: string) => resultTimeKey(BigInt(agentId), serviceHash)
const sameModel = (left: string, right: string) => left.trim().toLowerCase() === right.trim().toLowerCase()

/**
 * Every prepared audit with its model's excessive-price records in its evidence, and its evidence hash again. A record
 * goes with the part that audited its seller (so the seller's billing row carries bit 4 from that part's report); a
 * flag on a seller no part audited goes with the model's first part only, so no part sends a price-only row for a seller
 * another part reports. Only records of the audit's epoch whose outcome decided something are attached (a seller with
 * no audit gets its flags only); an audit without any is returned unchanged, so its hash stays the one KBF V2 names.
 */
export function attachExcessivePrice(audits: readonly PreparedModelAudit[], records: readonly ExcessivePriceRecordV1[]): PreparedModelAudit[] {
  const auditedByModel = new Map<string, Set<string>>()
  const firstPart = new Map<string, number>()
  for (const audit of audits) {
    const model = audit.model.trim().toLowerCase()
    const keys = auditedByModel.get(model) ?? new Set<string>()
    for (const row of audit.evidence.results) keys.add(keyOf(row.agentId, row.serviceHash))
    auditedByModel.set(model, keys)
    firstPart.set(model, Math.min(firstPart.get(model) ?? Number.POSITIVE_INFINITY, audit.evidence.part))
  }
  return audits.map((audit) => {
    const model = audit.model.trim().toLowerCase()
    const inPart = new Set(audit.evidence.results.map((row) => keyOf(row.agentId, row.serviceHash)))
    const auditedAnywhere = auditedByModel.get(model) ?? new Set<string>()
    const own = records.filter((record) => {
      if (!sameModel(record.model, audit.model) || record.epoch !== audit.evidence.epoch) return false
      const key = keyOf(record.agentId, record.serviceHash)
      if (inPart.has(key)) return record.outcome === 'flag' || record.outcome === 'pass'
      return record.outcome === 'flag' && !auditedAnywhere.has(key) && audit.evidence.part === firstPart.get(model)
    })
    return own.length === 0 ? audit : withExcessivePrice(audit, own)
  })
}

function withExcessivePrice(audit: PreparedModelAudit, records: readonly ExcessivePriceRecordV1[]): PreparedModelAudit {
  const sorted = [...records].sort((a, b) => (BigInt(a.agentId) === BigInt(b.agentId)
    ? a.serviceHash.localeCompare(b.serviceHash)
    : BigInt(a.agentId) < BigInt(b.agentId) ? -1 : 1))
  const evidence = { ...audit.evidence, excessivePrice: sorted }
  return { ...audit, evidence, evidenceHash: canonicalHashBytes32(evidence) }
}

/**
 * A billing audit of the excessive-price flags alone, for a top-used model none of whose sellers was audited this
 * epoch (every one priced above the audit's own cap, say), so its flags are never silent: an evidence document with no
 * seller results and the model's flags, written where the model audits' evidence goes. Null without flags.
 */
export function excessivePriceOnlyAudit(input: {
  evidenceDir: string
  runId: string
  epoch: string
  auditor: string
  model: string
  records: readonly ExcessivePriceRecordV1[]
}): PreparedModelAudit | null {
  const flags = input.records.filter((record) => sameModel(record.model, input.model) && record.epoch === input.epoch && record.outcome === 'flag')
  if (flags.length === 0) return null
  const key = `${input.model} excessive-price`
  const hash = modelHash(input.model)
  const evidence: ModelAuditEvidenceV1 = {
    version: 1,
    kind: 'antseed-verifier-model-audit-evidence',
    runId: input.runId,
    epoch: input.epoch,
    auditor: getAddress(input.auditor),
    model: input.model,
    modelHash: hash,
    part: 1,
    partCount: 1,
    references: [],
    kbfOptions: KBF_VERIFY_OPTIONS,
    results: [],
    excluded: [],
  }
  return withExcessivePrice({
    key,
    model: input.model,
    modelHash: hash,
    expectedEpoch: BigInt(input.epoch),
    evidence,
    evidenceHash: canonicalHashBytes32(evidence),
    evidencePath: modelAuditEvidencePath(input.evidenceDir, input.runId, key),
    results: [],
    references: [],
    auditEvidencePaths: [],
    referenceEvidence: [],
    readings: {},
  }, flags)
}

export async function prepareBilling(input: {
  suite: VerificationV2Suite
  self: string
  audit: PreparedModelAudit
} & Partial<ModuleGuards>): Promise<BillingPrepared> {
  const { suite, self, audit } = input
  const none = (reason: string): BillingPrepared => ({ audit: null, results: [], reasons: {}, heldFlags: [], dropped: [], reason })
  const epoch = audit.expectedEpoch
  if (!await suite.registry.isAuditWindowOpen(epoch)) {
    return { ...none(`the billing audit window of epoch ${epoch} is closed`), closed: true }
  }
  if (!await suite.auditorRegistry.canActAt(self, epoch, AUDITOR_ROLE.BILLING)) return none(`${self} has no billing role in epoch ${epoch}`)
  const [payout, checks] = await Promise.all([suite.auditorRegistry.payoutOfAt(self, epoch), suite.billing.checkConfigs()])
  const excessiveMode = billingCheckMode(checks[BILLING_CHECK.EXCESSIVE_PRICE])
  // One row per audited seller, plus each excessive-price flag on a seller the audit skipped (priced above the cap).
  const rows = audit.evidence.results.map((row) => ({ row, agentId: BigInt(row.agentId), serviceHash: row.serviceHash }))
  const excessive = new Map((audit.evidence.excessivePrice ?? []).map((record) => [keyOf(record.agentId, record.serviceHash), record]))
  const audited = new Set(rows.map((entry) => keyOf(entry.agentId, entry.serviceHash)))
  const unaudited = [...excessive.values()].filter((record) => !audited.has(keyOf(record.agentId, record.serviceHash)))
  const own = await selfOwnedAgents(suite, [...rows.map((entry) => entry.agentId), ...unaudited.map((record) => BigInt(record.agentId))], self, payout)

  const dropped: DroppedRow[] = []
  const reasons: Record<string, string> = {}
  const ready: GuardedRow[] = []
  /**
   * `observationOnly`: the row is an UNDETERMINED with nothing behind it but observe-only bits (no billing test ran). One
   * report replaces a live CLEAN and two a live FAULT on chain, so such a row never goes out over either decisive
   * verdict: a seller must not be able to clear its fault by being skipped, nor lose its CLEAN to an observation.
   */
  const consider = async (
    agentId: bigint, serviceHash: string, projection: ReturnType<typeof projectBilling>, candidate: SameCheckCandidate | null,
    options: { observationOnly: boolean; priceOnly: ReturnType<typeof projectBilling> | null; auditedAt: number },
  ) => {
    const drop = (reason: string, code: string) => dropped.push({ agentId, serviceHash, reason, code })
    if (own.has(agentId)) return drop('the agent is owned by this auditor or its payout address', 'self-audit')
    if (projection.verdict === null) return drop(projection.reason, 'no-billing-test')
    if (options.observationOnly && projection.verdict === BILLING_VERDICT.UNDETERMINED) {
      const live = await suite.billing.liveBillingVerdict(agentId, serviceHash)
      if (live === BILLING_VERDICT.FAULT || live === BILLING_VERDICT.CLEAN) {
        return drop(`an observation alone is not sent over the seller's live billing ${live === BILLING_VERDICT.FAULT ? 'FAULT' : 'CLEAN'}`, 'observation-only')
      }
    }
    const round = await suite.billing.reportRoundAt(epoch, agentId, serviceHash)
    const key = await suite.billing.reportKey(epoch, agentId, serviceHash, audit.modelHash, round)
    const previous = await suite.billing.reportOf(key, self)
    if (previous.verdict === projection.verdict && previous.faultFlags === projection.flags) return drop('already reported this round', 'already-on-chain')
    reasons[keyOf(agentId, serviceHash)] = projection.reason
    const fallback = options.priceOnly?.verdict === BILLING_VERDICT.FAULT ? { verdict: options.priceOnly.verdict, flags: options.priceOnly.flags } : null
    ready.push({
      agentId, serviceHash, verdict: projection.verdict, flags: projection.flags, auditedAt: options.auditedAt, candidate,
      ...(options.observationOnly ? { publicOnly: true } : {}), ...(candidate && fallback ? { fallback } : {}),
    })
  }
  for (const { row, agentId, serviceHash } of rows) {
    const readings = audit.readings?.[keyOf(agentId, serviceHash)]
    if (!readings) { dropped.push({ agentId, serviceHash, reason: 'no readings for this result', code: 'no-readings' }); continue }
    const record = excessive.get(keyOf(agentId, serviceHash)) ?? null
    const projection = projectBilling({ readings: readings.readings, billing: readings.billing, excessive: record, checks })
    const billingReadings = readings.readings.filter((reading) => reading.subject === 'billing' && reading.inactive === undefined)
    const testsRan = billingReadings.some((reading) => reading.outcome !== 'not-run')
    // The excessive-price bit is judged on public data (a signed offer, settlement events, a reference price), not on
    // fresh material of this auditor's: a FAULT that only bit 4 makes skips the third-opinion rule and the same-check,
    // and one they hold still goes out with bit 4 alone when that bit is a fault by itself.
    const priceFault = (projection.fault & EXCESSIVE_PRICE_BIT) !== 0
      ? projectBilling({ excessive: record, checks })
      : null
    const testFault = (projection.fault & ~EXCESSIVE_PRICE_BIT) !== 0
    const candidate = projection.verdict === null || (projection.verdict === BILLING_VERDICT.FAULT && !testFault) ? null : sameCheckCandidate(
      row, projection.verdict === BILLING_VERDICT.FAULT ? 2 : projection.verdict,
      billingReadings.filter((reading) => reading.outcome === 'flag').map((reading) => reading.check),
      billingReadings.filter((reading) => reading.outcome === 'pass').map((reading) => reading.check),
    )
    await consider(agentId, serviceHash, projection, candidate, { observationOnly: !testsRan, priceOnly: priceFault, auditedAt: rowAuditedAt(audit, row) })
  }
  for (const record of unaudited) {
    const agentId = BigInt(record.agentId)
    // Nothing is sent for a seller the audit never asked, except an excessive-price flag the contract counts: a FAULT
    // when bit 4 has a penalty, else an observation (never over a live CLEAN or FAULT). A pass, or a disabled bit 4, sends
    // nothing: an UNDETERMINED on it would replace the seller's live verdict without any billing test behind it.
    if (record.outcome !== 'flag') {
      dropped.push({ agentId, serviceHash: record.serviceHash, reason: `not audited, and its excessive-price check is ${record.outcome}: nothing is sent`, code: 'not-audited' })
      continue
    }
    if (excessiveMode === 'disabled') {
      dropped.push({ agentId, serviceHash: record.serviceHash, reason: 'not audited, and the excessive-price check is disabled on chain', code: 'not-audited' })
      continue
    }
    const projection = projectBilling({ excessive: record, checks })
    await consider(agentId, record.serviceHash, projection, null, { observationOnly: true, priceOnly: null, auditedAt: 0 })
  }
  const guarded = await guardRows(audit.modelHash, ready, input)
  dropped.push(...guarded.dropped)
  const heldFlags: string[] = []
  for (const row of guarded.kept) {
    if (row.fallbackReason === undefined) continue
    if (row.fallbackHeld) heldFlags.push(`agent ${row.agentId}: its tests' flags are held (${row.fallbackReason})`)
    reasons[keyOf(row.agentId, row.serviceHash)] = `raised ${describeBits(row.flags)} (the tests' flags are held: ${row.fallbackReason})`
  }
  const results = sortRows(guarded.kept.map(({ agentId, serviceHash, verdict, flags }) => ({
    agentId, serviceHash, verdict: verdict as BillingServiceResult['verdict'], faultFlags: flags,
  })))
  if (results.length === 0) return { audit: null, results, reasons, heldFlags, dropped, reason: 'no billing result left to send' }
  return {
    audit: {
      ...withConfirmations(audit, guarded.kept),
      results: results.map((result) => ({ agentId: result.agentId, serviceHash: result.serviceHash, verdict: result.verdict as never })),
    },
    results, reasons, heldFlags, dropped, reason: null,
  }
}

/**
 * A billing audit cut to what one transaction takes: at most `BILLING_MAX_RESULTS` rows (`TooManyResults` above). A
 * model audit part holds at most that many audited sellers, but the price flags of sellers no part audited come on
 * top, and a price-only audit is all flags, so the final sorted rows are cut again. Each chunk is an audit of its own:
 * its own ledger key, evidence path and evidence hash (the evidence names the chunk), so a sent chunk never stands for
 * another. An audit that fits is returned as it is.
 */
export function splitBillingAudit(
  audit: PreparedModelAudit, results: readonly BillingServiceResult[], max: number = BILLING_MAX_RESULTS,
): Array<{ audit: PreparedModelAudit; results: BillingServiceResult[] }> {
  if (results.length <= max) return [{ audit, results: [...results] }]
  const sorted = sortRows([...results])
  const chunkCount = Math.ceil(sorted.length / max)
  return Array.from({ length: chunkCount }, (_, index) => {
    const chunk = sorted.slice(index * max, (index + 1) * max)
    const evidence = { ...audit.evidence, billingChunk: { chunk: index + 1, chunkCount } }
    const suffix = `billing-${index + 1}-of-${chunkCount}`
    return {
      audit: {
        ...audit,
        key: `${audit.key} ${suffix}`,
        evidence,
        evidenceHash: canonicalHashBytes32(evidence),
        evidencePath: audit.evidencePath.endsWith('.evidence.json')
          ? `${audit.evidencePath.slice(0, -'.evidence.json'.length)}.${suffix}.evidence.json`
          : `${audit.evidencePath}.${suffix}`,
        results: chunk.map((result) => ({ agentId: result.agentId, serviceHash: result.serviceHash, verdict: result.verdict as never })),
      },
      results: chunk,
    }
  })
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

/**
 * Checks right before a send: the window is still open, the role still holds at the audited epoch, and every row still
 * goes out as it was prepared on the reports read now (`recheckRows`).
 */
export async function recheckBilling(
  suite: VerificationV2Suite, self: string, audit: PreparedModelAudit, again: RecheckInput<BillingServiceResult>,
): Promise<string | null> {
  if (!await suite.registry.isAuditWindowOpen(audit.expectedEpoch)) return `the billing audit window of epoch ${audit.expectedEpoch} closed`
  if (!await suite.auditorRegistry.canActAt(self, audit.expectedEpoch, AUDITOR_ROLE.BILLING)) return 'this auditor lost its billing role'
  const rowsOf = (results: readonly BillingServiceResult[]) => results.map((result) => ({ ...result, flags: result.faultFlags }))
  return recheckRows(audit, rowsOf(again.results), async () => {
    const now = await prepareBilling({ suite, self, audit: again.original, ...await again.guards() })
    return { ...now, rows: rowsOf(now.results) }
  })
}

/** One line per check bit of the contract: `disabled`, `observe` or its penalty, for `verifier v2-status`. */
export async function describeChecks(suite: VerificationV2Suite): Promise<string[]> {
  const checks = await suite.billing.checkConfigs()
  return BILLING_CHECK_BITS.map((bit) => `${describeBits(1 << bit)}: ${billingCheckLabel(checks[bit])}`)
}
