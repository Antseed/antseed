import { getAddress } from 'ethers'
import { canonicalHashBytes32, canonicalJsonStringify } from '@antseed/fingerprints'
import {
  BILLING_VERDICT, type ServiceAuditedEvent, type ServiceBillingAuditedEvent,
  type VerificationV2Suite, type VerifierVerdict,
} from '@antseed/node/payments'
import type { SameCheckCandidate, SameCheckConfirmationV1, SameCheckDecision } from '../same-check.js'
import { resultTimeKey, type ModelAuditSellerResultV1, type PreparedModelAudit } from '../model-audit.js'
import type { ReportEvent } from '../pending-confirmations.js'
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

/** Rows sorted as the V2 audits require: by agent id, then service hash, strictly ascending. */
export { sortByAgentAndService as sortRows } from '@antseed/node/payments'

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

/** A billing service event with its `faultFlags` split into penalizing bits (on a FAULT) and observe-only bits (on any verdict). */
export function billingReportEvent(event: ServiceBillingAuditedEvent, observeMask: number): ReportEvent {
  return {
    ...asServiceAudited(event),
    checkFlags: event.verdict === BILLING_VERDICT.FAULT ? (event.faultFlags & ~observeMask) : 0,
    observedFlags: event.faultFlags & observeMask,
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
    ...(row.confirming ? { confirming: row.confirming, confirmsDiff: true } : {}),
  }
}

/**
 * What the epoch's reports and the service's record say about one module's rows before they are sent (`moduleGuards`).
 * Each takes the model hash and the rows, and answers one entry per row, in order.
 */
export interface ModuleGuards {
  /** What this auditor, or the service's record, already has on chain (`submission-delta.ts`). */
  alreadyOnChain(modelHash: string, candidates: readonly DeltaCandidate[]): Promise<AlreadyOnChain[]>
  /** A recent DIFF that must stand (`diff-hold.ts`); KBF V2 only. */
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
  verdict: number
  flags: number
  /** When its audit finished (`PreparedModelAudit.auditedAt`); 0 when the seller was not audited. */
  auditedAt: number
  /** The row as another auditor's report is matched against it; null when it rests on public data alone. */
  candidate: SameCheckCandidate | null
  /** The row rests on public data alone, with no test of the seller behind it. */
  publicOnly?: boolean
  /** What is still sent when the tests' flags are held (a billing row's excessive-price flag). */
  fallback?: { verdict: number; flags: number } | null
  /** Why only the fallback is sent, and whether a later submit may still send the tests' flags. */
  fallbackReason?: string
  fallbackHeld?: boolean
  /** The waiting DIFF the row answers (`same-check.ts`), for its evidence. */
  confirmation?: SameCheckConfirmationV1
}

/** When a result's audit finished, as a ledger keeps it; its earliest request when the preparation gave no time. */
export function rowAuditedAt(audit: Pick<PreparedModelAudit, 'auditedAt'>, row: ModelAuditSellerResultV1): number {
  return audit.auditedAt?.[resultTimeKey(BigInt(row.agentId), row.serviceHash)] ?? row.auditedAt ?? 0
}

/**
 * Runs `rows` through the guards, in order: what is already on chain, the DIFF hold, the third opinion, the same-check.
 * A row resting on public data alone skips the last two: it is no opinion on another auditor's audit. A row they block
 * that has a fallback goes on as the fallback, once it too is checked against the chain.
 */
export async function guardRows<R extends GuardedRow>(
  modelHash: string, rows: readonly R[], guards: Partial<ModuleGuards>,
): Promise<{ kept: R[]; dropped: DroppedRow[] }> {
  let kept = [...rows]
  const dropped: DroppedRow[] = []
  const drop = (row: R, reason: string, code: string, held = false) => {
    dropped.push({ agentId: row.agentId, serviceHash: row.serviceHash, reason, code, ...(held ? { held: true as const } : {}) })
    kept = kept.filter((entry) => entry !== row)
  }
  const block = (row: R, reason: string, code: string, held = false) => {
    if (!row.fallback) return drop(row, reason, code, held)
    Object.assign(row, { ...row.fallback, candidate: null, publicOnly: true, fallback: null, fallbackReason: reason, fallbackHeld: held })
  }
  const dropOnChain = async (checked: readonly R[]) => {
    if (!guards.alreadyOnChain || checked.length === 0) return
    const answers = await guards.alreadyOnChain(modelHash, checked.map((row) => ({
      agentId: row.agentId, serviceHash: row.serviceHash, verdict: row.verdict as VerifierVerdict, flags: row.flags, auditedAt: row.auditedAt,
      ...(row.publicOnly ? { publicOnly: true } : {}),
    })))
    checked.forEach((row, index) => {
      if (answers[index] === true) drop(row, 'already recorded on chain', 'already-on-chain')
      else if (answers[index] === 'superseded') {
        drop(row, 'held: older than your own report with another verdict or other checks, which stands; a newer audit of this seller can change it', 'superseded', true)
      }
    })
  }
  await dropOnChain(kept)
  if (guards.diffHold && kept.length > 0) {
    const checked = kept
    const reasons = await guards.diffHold(modelHash, checked.map((row) => ({
      agentId: row.agentId, serviceHash: row.serviceHash, verdict: row.verdict as VerifierVerdict, auditedAt: row.auditedAt,
    })))
    checked.forEach((row, index) => { if (reasons[index]) drop(row, reasons[index]!, 'diff-hold') })
  }
  const opinions = () => kept.filter((row) => row.candidate !== null)
  const judged = opinions()
  if (guards.thirdOpinion && judged.length > 0) {
    const reasons = await guards.thirdOpinion(modelHash, judged.map((row) => row.candidate!))
    judged.forEach((row, index) => { if (reasons[index]) block(row, reasons[index]!, 'third-opinion') })
  }
  const checked = opinions()
  if (guards.sameCheck && checked.length > 0) {
    const decisions = await guards.sameCheck(modelHash, checked.map((row) => row.candidate!))
    checked.forEach((row, index) => {
      const decision = decisions[index]
      if (!decision) return
      if (decision.kind === 'send') row.confirmation = decision.confirmation
      else block(row, decision.reason, decision.kind === 'hold' ? 'confirmation-hold' : decision.code, decision.kind === 'hold')
    })
  }
  await dropOnChain(kept.filter((row) => row.fallbackReason !== undefined))
  return { kept, dropped }
}

/**
 * The audit with `evidence` in place of its own and its hash again. KBF V2 and billing send one prepared audit, each with
 * its own additions, so evidence that hashes differently gets a file of its own beside the original, named by `tag` and
 * its hash: one contract's evidence never overwrites the file the other's ledger names, and the same evidence always has
 * the same name. Evidence that hashes the same keeps its path.
 */
export function withEvidenceVariant(audit: PreparedModelAudit, evidence: PreparedModelAudit['evidence'], tag: string): PreparedModelAudit {
  const evidenceHash = canonicalHashBytes32(evidence)
  if (normalized(evidenceHash) === normalized(audit.evidenceHash)) return { ...audit, evidence }
  const suffix = ['.evidence.json', '.json'].find((end) => audit.evidencePath.endsWith(end)) ?? ''
  const stem = audit.evidencePath.slice(0, audit.evidencePath.length - suffix.length)
  return { ...audit, evidence, evidenceHash, evidencePath: `${stem}.${tag}-${evidenceHash.slice(2, 10)}${suffix}` }
}

/**
 * The audit with the waiting DIFF each sent row answers in its evidence, as `prepareModelAudits` stores it, and its
 * evidence hash again. Without any it is returned unchanged, so KBF V2 and billing keep naming one document.
 */
export function withConfirmations(audit: PreparedModelAudit, rows: readonly GuardedRow[]): PreparedModelAudit {
  const confirmations = new Map(rows.filter((row) => row.confirmation).map((row) => [resultTimeKey(row.agentId, row.serviceHash), row.confirmation!]))
  if (confirmations.size === 0) return audit
  const results = audit.evidence.results.map((row) => {
    const confirmation = confirmations.get(resultTimeKey(BigInt(row.agentId), row.serviceHash))
    return confirmation ? { ...row, confirmation } : row
  })
  return withEvidenceVariant(audit, { ...audit.evidence, results }, 'confirmations')
}

/** The rows of an audit about to be sent, as they were prepared, and the audit they were prepared from. */
export interface RecheckInput<Result> {
  /** The audit as the preparation took it, before its confirmations and its split into transactions. */
  original: PreparedModelAudit
  results: readonly Result[]
  /** The guards over reports read now, never the ones the preparation read. */
  guards: () => Promise<ModuleGuards>
}

type SentRow = { agentId: bigint; serviceHash: string; verdict: number; flags: number }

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
