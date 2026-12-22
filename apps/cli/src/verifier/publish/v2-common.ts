import { dirname, resolve } from 'node:path'
import { getAddress } from 'ethers'
import { canonicalHashBytes32, canonicalJsonStringify } from '@antseed/fingerprints'
import {
  BILLING_VERDICT, VERIFIER_VERDICT,
  type ServiceAuditedEvent, type ServiceBillingAuditedEvent, type VerificationV2Suite, type VerifierVerdict,
} from '@antseed/node/payments'
import type { SameCheckCandidate, SameCheckConfirmationV1, SameCheckDecision } from '../same-check.js'
import { scopeConfirmation, type AuditCheckId } from '../audit-checks.js'
import { resultTimeKey, type ModelAuditSellerResultV1, type PreparedModelAudit } from '../model-audit.js'
import { VERDICT_NAMES, type ReportEvent } from '../pending-confirmations.js'
import type { AlreadyOnChain, DeltaCandidate, SubmissionCandidate } from '../submission-delta.js'
import { asError, normalized } from '../utils.js'

/** A row the V2 publishers dropped before sending, with why. */
export interface DroppedRow {
  agentId: bigint
  serviceHash: string
  reason: string
  /** The reason as a fixed code, for a dry run's record (`PreparedRowDecisionV1.reasonCode`). */
  code: string
  /** Still to be sent this epoch: a later submit decides again, or a newer audit of the seller is needed. */
  held?: true
}

/** Rows sorted as the contract requires: by agent id, then service hash, strictly ascending. */
export { sortServiceResults as sortRows } from '@antseed/node/payments'

/**
 * The agents this auditor may not report on: owned by its signing address or by its payout address at the epoch.
 * The contract skips such a row without recording it, so it would only cost gas. An agent whose owner cannot be read is
 * kept: the contract skips unknown agents itself.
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

/** A KBF V2 service event as the report readers take it (`ReportEvent`): a DIFF with the checks it names. */
export function asServiceAudited(event: ServiceAuditedEvent): ReportEvent {
  const { round, checks, ...rest } = event
  return { ...rest, round: Number(round), checkFlags: event.verdict === VERIFIER_VERDICT.DIFF ? checks : 0 }
}

/** A billing service event as the event cache keeps it: every bit it flags, whatever the owner has them do now. */
export function asServiceBillingAudited(event: ServiceBillingAuditedEvent): ReportEvent {
  const { round, faultFlags, ...rest } = event
  return { ...rest, round: Number(round), checkFlags: faultFlags }
}

/**
 * That event as the report readers take it. A FAULT (2) is a DIFF (2) that names the bits with a penalty; observe-only
 * bits (`observeMask`) ride on any verdict and ask for no confirmation, so they are kept apart.
 */
export function billingReportEvent(event: ReportEvent, observeMask: number): ReportEvent {
  const flags = event.checkFlags ?? 0
  return { ...event, checkFlags: event.verdict === BILLING_VERDICT.FAULT ? flags & ~observeMask : 0, observedFlags: flags & observeMask }
}

/**
 * The same-check's candidate for one row, with one contract's verdict and checks alone (`checkFlags`): a row made to
 * confirm another contract's report is a first look here.
 */
export function sameCheckCandidate(
  row: ModelAuditSellerResultV1, verdict: VerifierVerdict, tests: Pick<SameCheckCandidate, 'flaggedBy' | 'passedBy'>, checkFlags: (check: AuditCheckId) => number,
): SameCheckCandidate {
  const confirming = scopeConfirmation(row.confirming, checkFlags)
  return {
    agentId: BigInt(row.agentId),
    serviceHash: row.serviceHash,
    verdict,
    auditedAt: row.auditedAt ?? 0,
    peerId: row.peerId,
    flaggedBy: tests.flaggedBy,
    passedBy: tests.passedBy,
    ...(row.betweenBy ? { betweenBy: row.betweenBy } : {}),
    ...(confirming ? { confirming, confirmsDiff: true } : {}),
  }
}

/**
 * What the epoch's reports and the service's record say about an audit's rows before they are sent (`moduleGuards`).
 * Each takes the model hash and the rows, and answers one entry per row, in order.
 */
export interface ModuleGuards {
  /** What this auditor, or the service's record, already has on chain (`submission-delta.ts`). */
  alreadyOnChain(modelHash: string, candidates: readonly DeltaCandidate[]): Promise<AlreadyOnChain[]>
  /** A recent DIFF that must stand (`diff-hold.ts`): KBF V2 only. */
  diffHold?(modelHash: string, candidates: readonly SubmissionCandidate[]): Promise<Array<string | null>>
  /** Never a third opinion (`third-opinion.ts`). */
  thirdOpinion(modelHash: string, candidates: readonly SubmissionCandidate[]): Promise<Array<string | null>>
  /** A DIFF is confirmed only by the same check (`same-check.ts`). */
  sameCheck(modelHash: string, candidates: readonly SameCheckCandidate[]): Promise<Array<SameCheckDecision | null>>
}

/** A row on its way out: its verdict and check bits, and how the guards see it. */
export interface GuardedRow {
  agentId: bigint
  serviceHash: string
  verdict: VerifierVerdict
  flags: number
  /** When its audit finished (`PreparedModelAudit.auditedAt`). */
  auditedAt: number
  /** The row as another auditor's report is matched against it. */
  candidate: SameCheckCandidate
  /** The waiting DIFF the row answers (`same-check.ts`), for its evidence. */
  confirmation?: SameCheckConfirmationV1
}

/** When a result's audit finished, as a ledger keeps it; its earliest request when the preparation gave no time. */
export function rowAuditedAt(audit: Pick<PreparedModelAudit, 'auditedAt'>, row: ModelAuditSellerResultV1): number {
  return audit.auditedAt?.[resultTimeKey(BigInt(row.agentId), row.serviceHash)] ?? row.auditedAt ?? 0
}

/** Runs `rows` through the guards, in order: what is already on chain, the DIFF hold, the third opinion, the same-check. */
export async function guardRows<R extends GuardedRow>(
  modelHash: string, rows: readonly R[], guards: Partial<ModuleGuards>,
): Promise<{ kept: R[]; dropped: DroppedRow[] }> {
  let kept = [...rows]
  const dropped: DroppedRow[] = []
  const runStage = async (fn: (checked: readonly R[], drop: (row: R, reason: string, code: string, held?: boolean) => void) => Promise<void>) => {
    if (kept.length === 0) return
    const removed = new Set<R>()
    const drop = (row: R, reason: string, code: string, held = false) => {
      dropped.push({ agentId: row.agentId, serviceHash: row.serviceHash, reason, code, ...(held ? { held: true as const } : {}) })
      removed.add(row)
    }
    await fn(kept, drop)
    if (removed.size > 0) kept = kept.filter((entry) => !removed.has(entry))
  }
  if (guards.alreadyOnChain) {
    await runStage(async (checked, drop) => {
      const answers = await guards.alreadyOnChain!(modelHash, checked.map((row) => ({
        agentId: row.agentId, serviceHash: row.serviceHash, verdict: row.verdict, flags: row.flags, auditedAt: row.auditedAt,
      })))
      checked.forEach((row, index) => {
        if (answers[index] === true) drop(row, 'already recorded on chain', 'already-on-chain')
        else if (answers[index] === 'superseded') {
          drop(row, 'held: older than your own report with another verdict or other checks, which stands; a newer audit of this seller can change it', 'superseded', true)
        }
      })
    })
  }
  if (guards.diffHold) {
    await runStage(async (checked, drop) => {
      const reasons = await guards.diffHold!(modelHash, checked.map((row) => ({
        agentId: row.agentId, serviceHash: row.serviceHash, verdict: row.verdict, auditedAt: row.auditedAt,
      })))
      checked.forEach((row, index) => { if (reasons[index]) drop(row, reasons[index]!, 'diff-hold') })
    })
  }
  if (guards.thirdOpinion) {
    await runStage(async (checked, drop) => {
      const reasons = await guards.thirdOpinion!(modelHash, checked.map((row) => row.candidate))
      checked.forEach((row, index) => { if (reasons[index]) drop(row, reasons[index]!, 'third-opinion') })
    })
  }
  if (guards.sameCheck) {
    await runStage(async (checked, drop) => {
      const decisions = await guards.sameCheck!(modelHash, checked.map((row) => row.candidate))
      checked.forEach((row, index) => {
        const decision = decisions[index]
        if (!decision) return
        if (decision.kind === 'send') row.confirmation = decision.confirmation
        else drop(row, decision.reason, decision.kind === 'hold' ? 'confirmation-hold' : decision.code, decision.kind === 'hold')
      })
    })
  }
  return { kept, dropped }
}

/**
 * The audit with `evidence` in place of its own and its hash again. Evidence that hashes differently gets a file of its
 * own beside the original, named by `tag` and its hash: it never overwrites the file a ledger already names, and the same
 * evidence always has the same name. Evidence that hashes the same keeps its path.
 */
export function withEvidenceVariant(audit: PreparedModelAudit, evidence: PreparedModelAudit['evidence'], tag: string): PreparedModelAudit {
  const evidenceHash = canonicalHashBytes32(evidence)
  if (normalized(evidenceHash) === normalized(audit.evidenceHash)) return { ...audit, evidence }
  const suffix = ['.evidence.json', '.json'].find((end) => audit.evidencePath.endsWith(end)) ?? ''
  const stem = audit.evidencePath.slice(0, audit.evidencePath.length - suffix.length)
  return { ...audit, evidence, evidenceHash, evidencePath: `${stem}.${tag}-${evidenceHash.slice(2, 10)}${suffix}` }
}

/**
 * The audit with only the rows that are sent (`kept`), each with the waiting DIFF it answers and the
 * verdict actually submitted on-chain (preserving `localVerdict` when the all-tests verdict differs):
 * a row left out keeps nothing in the evidence, its references, its audit files or its audit time, so
 * nothing of it is published, its questions are not retired for it, and the evidence lists exactly the
 * results and verdicts the transaction records. The evidence is hashed again: two submits that send
 * different rows or projected verdicts of one model are two audits. `tag` names the contract in the file.
 */
export function pruneAuditToKept(audit: PreparedModelAudit, kept: readonly GuardedRow[], tag = 'kbf'): PreparedModelAudit {
  const keptRows = new Map(kept.map((row) => [resultTimeKey(row.agentId, row.serviceHash), row]))
  const results = audit.evidence.results.flatMap(({ confirmation: _confirmation, ...row }): ModelAuditSellerResultV1[] => {
    const keptRow = keptRows.get(resultTimeKey(row.agentId, row.serviceHash))
    if (!keptRow) return []
    const submittedVerdict = VERDICT_NAMES[keptRow.verdict]
    const rewriteVerdict = row.verdict !== undefined && submittedVerdict !== undefined && submittedVerdict !== row.verdict
    return [{
      ...row,
      ...(rewriteVerdict ? { verdict: submittedVerdict, localVerdict: row.verdict } : {}),
      ...(keptRow.confirmation ? { confirmation: keptRow.confirmation } : {}),
    }]
  })
  const sets = results.flatMap((row) => [row.extension, row.extension2].filter((set) => set !== undefined))
  const referenceIds = new Set([...results, ...sets].map((set) => set.referenceId))
  // The evidence names each file relative to itself; the variant stays in the same directory, so the paths stay valid.
  const directory = dirname(audit.evidencePath)
  const files = new Set([...results, ...sets].map((set) => resolve(directory, set.audit.evidencePath)))
  const { extensionRule: _rule, extensionRules, ...rest } = audit.evidence
  const ruleIds = new Set<string | undefined>([...results.map((row) => row.decisionRule), ...sets.map((set) => set.rule)])
  const rules = extensionRules?.filter((rule) => ruleIds.has(rule.id)) ?? []
  const evidence: PreparedModelAudit['evidence'] = {
    ...rest,
    references: audit.evidence.references.filter((reference) => referenceIds.has(reference.referenceId)),
    // As `prepareModelAudits` writes them: every rule used, and the one rule when there is only one.
    ...(rules.length === 1 ? { extensionRule: rules[0]! } : {}),
    ...(rules.length > 0 ? { extensionRules: rules } : {}),
    results,
  }
  return withEvidenceVariant({
    ...audit,
    references: audit.references.filter((entry) => referenceIds.has(entry.reference.referenceId)),
    auditEvidencePaths: audit.auditEvidencePaths.filter((path) => files.has(resolve(path))),
    ...(audit.auditedAt ? { auditedAt: Object.fromEntries(Object.entries(audit.auditedAt).filter(([key]) => keptRows.has(key))) } : {}),
  }, evidence, tag)
}

/** The rows of an audit about to be sent, as they were prepared, and the audit they were prepared from. */
export interface RecheckInput<Result> {
  /** The audit as the preparation took it, before its confirmations. */
  original: PreparedModelAudit
  results: readonly Result[]
  /** The guards over reports read now, never the ones the preparation read. */
  guards: () => Promise<ModuleGuards>
}

type SentRow = { agentId: bigint; serviceHash: string; verdict: VerifierVerdict; flags: number }

/**
 * Prepares the audit again on what the chain says now, and says why one of its rows may no longer go out as it was
 * prepared, or null. Between the two come the evidence, the upload and the sends before it, minutes on a slow RPC,
 * and meanwhile another auditor can report on the same seller, or this auditor's confirmation turn can end. A read that
 * fails is a reason too, so the check never fails open.
 */
export async function recheckRows(
  audit: PreparedModelAudit, rows: readonly SentRow[],
  prepareAgain: () => Promise<{ audit: PreparedModelAudit | null; rows: readonly SentRow[]; dropped: readonly DroppedRow[]; reason: string | null }>,
): Promise<string | null> {
  try {
    const now = await prepareAgain()
    const keyOf = (row: { agentId: bigint | string; serviceHash: string }) => resultTimeKey(BigInt(row.agentId), row.serviceHash)
    const still = new Map(now.rows.map((row) => [keyOf(row), row]))
    const reasons = new Map(now.dropped.map((row) => [keyOf(row), row.reason]))
    const confirmationsOf = (from: PreparedModelAudit | null) => new Map(
      (from?.evidence.results ?? []).map((row) => [keyOf(row), canonicalJsonStringify(row.confirmation ?? null)]),
    )
    const before = confirmationsOf(audit)
    const after = confirmationsOf(now.audit)
    const changed = rows.flatMap((row) => {
      const key = keyOf(row)
      const current = still.get(key)
      if (!current) return [`agent ${row.agentId}: ${reasons.get(key) ?? now.reason ?? 'it may no longer be sent'}`]
      if (current.verdict !== row.verdict || current.flags !== row.flags) return [`agent ${row.agentId}: its result is another one now`]
      return before.get(key) === after.get(key) ? [] : [`agent ${row.agentId}: the waiting DIFF it answers changed since its evidence was prepared`]
    })
    if (changed.length === 0) return null
    return `${changed.length} of its ${rows.length} result(s) changed since it was prepared (${changed[0]}${changed.length > 1 ? ', …' : ''})`
  } catch (error) {
    return `could not re-read this epoch's reports right before sending (${asError(error).message})`
  }
}
