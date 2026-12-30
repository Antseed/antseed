import { VERIFIER_VERDICT } from '@antseed/node/payments'
import type { ModelAuditSellerResultV1 } from '../model-audit.js'
import type { ModuleReports } from '../module-reports.js'
import { epochReports, isDiffAnswered, isProvenAlone, isSettled, reportKey, voterOf } from '../pending-confirmations.js'
import { normalized } from '../utils.js'
import { ANSWER_SECONDS, flagsOf, overdueAt, type ServiceAuditKind, type SignedServiceAudit } from './reports.js'

/**
 * Which audits go through the auditor channel, and when they are sent. A model with a DIFF, or a billing FAULT (a DIFF on
 * the billing audits), waits as a whole and on both contracts until another auditor has answered it, so that a seller learns
 * of it only once both reports are on-chain together: either contract's evidence shows the whole audit. Once nobody is left
 * who could answer, after a day, or a day before the epoch ends, the first audit goes out alone; a confirmation then takes
 * place on-chain.
 */

/** How long each auditor has to send a bundle before the next one may too. */
const SENDER_TURN_SECONDS = 60 * 60

type Row = Pick<ModelAuditSellerResultV1, 'verdict' | 'confirmation'>

/** Whether the result answers a report that only the channel has. */
export function answersChannel(row: Pick<Row, 'confirmation'>): boolean {
  return row.confirmation !== undefined && row.confirmation.evidenceUri === undefined
}

/** Whether a model with these results is held: one answers a channel report, or is a DIFF nobody else has reported yet. */
export function needsChannel(rows: readonly Row[], now: number, epochEndsAt: number): boolean {
  return rows.some(answersChannel)
    || (now < epochEndsAt - ANSWER_SECONDS && rows.some((row) => row.verdict === 'DIFF' && !row.confirmation?.sameCheck))
}

/**
 * Whether two other auditors had settled one of the audit's sellers before this audit was shared, or on-chain. Such a third
 * opinion is never sent, however early it was decided: a late SAME would clear the DIFF that the two confirmed. Only a DIFF
 * that needs no second auditor is (`isProvenAlone`).
 */
export function isThirdOpinion(
  audit: SignedServiceAudit,
  { events: all, opinionEvents: events = all, payoutByAuditor, revoked }: Pick<ModuleReports, 'events' | 'opinionEvents' | 'payoutByAuditor' | 'revoked'>,
): boolean {
  const voter = payoutByAuditor.get(audit.auditor) ?? audit.auditor
  // On-chain reports first, then the channel's by the time they were shared.
  const shared = events.findIndex((event) => event.transactionHash === audit.evidenceHash)
  const reports = epochReports((shared < 0 ? events : events.slice(0, shared)).filter((event) => voterOf(event) !== voter), { revoked })
  return audit.serviceResults.some((row) => {
    const report = reports.get(reportKey(BigInt(row.agentId), row.serviceHash, audit.modelHash))
    return report !== undefined && isSettled(report) && !(row.verdict === VERIFIER_VERDICT.DIFF && isProvenAlone(report, flagsOf(row)))
  })
}

/**
 * `audits` without those that answer a DIFF of one of `unsent` with an UNDETERMINED: their evidence names that DIFF, so
 * they never go out without it.
 */
export function withoutUnsentDiffs(audits: readonly SignedServiceAudit[], unsent: readonly SignedServiceAudit[]): SignedServiceAudit[] {
  const isUnsentDiff = (answer: SignedServiceAudit, agentId: string, service: string) => unsent.some((audit) => (
    audit.kind === answer.kind && audit.auditor !== answer.auditor && audit.finishedAt <= answer.finishedAt && normalized(audit.modelHash) === normalized(answer.modelHash)
    && audit.serviceResults.some((row) => row.verdict === VERIFIER_VERDICT.DIFF && row.agentId === agentId && normalized(row.serviceHash) === normalized(service))
  ))
  const kept = audits.filter((audit) => !audit.serviceResults.some((row) => (
    row.verdict === VERIFIER_VERDICT.UNDETERMINED && isUnsentDiff(audit, row.agentId, row.serviceHash)
  )))
  // One left out may hold a DIFF that another one answers.
  return kept.length === audits.length ? kept : withoutUnsentDiffs(kept, [...unsent, ...audits.filter((audit) => !kept.includes(audit))])
}

/** Signed audits of one model that go out together, oldest first, and since when they are ready. */
export interface AuditBundle<A extends SignedServiceAudit = SignedServiceAudit> {
  audits: A[]
  readyAt: number
}

/**
 * The signed audits to send now, one bundle per model: all of a model's once each of their DIFFs is answered by the
 * reports of its contract (the chain's and the channel's together) or has nobody left who could answer it; otherwise, once
 * one is overdue, that one with every audit that waits for nothing. An audit also waits for its auditor's audit of the same
 * seller on the other contract, until that one is overdue: its evidence shows both.
 * An UNDETERMINED never goes out before the DIFF it answers.
 */
export function auditsToSend(
  audits: readonly SignedServiceAudit[], reports: Readonly<Partial<Record<ServiceAuditKind, Pick<ModuleReports, 'reports' | 'pending'>>>>,
  now: number, epochEndsAt: number,
): AuditBundle[] {
  const waitsForNothing = (audit: SignedServiceAudit, orNobodyLeft: boolean) => audit.serviceResults.every((row) => {
    if (row.verdict !== VERIFIER_VERDICT.DIFF) return true
    const key = reportKey(BigInt(row.agentId), row.serviceHash, audit.modelHash)
    const report = reports[audit.kind]?.reports.get(key)
    if (report === undefined) return false
    return isDiffAnswered(report, flagsOf(row)) || (orNobodyLeft && reports[audit.kind]!.pending.some((entry) => (
      entry.nobodyLeft && reportKey(entry.agentId, entry.serviceHash, entry.modelHash) === key
    )))
  })
  const isAnswered = (audit: SignedServiceAudit) => waitsForNothing(audit, true)
  const models = new Map<string, SignedServiceAudit[]>()
  for (const audit of [...audits].sort((left, right) => left.finishedAt - right.finishedAt)) {
    const model = normalized(audit.modelHash)
    models.set(model, [...models.get(model) ?? [], audit])
  }
  return [...models.values()].flatMap((model) => {
    if (model.every(isAnswered)) {
      // When the last one that could answer dropped out is not recorded, so the others' turns to send start once it is overdue.
      const isSettledNow = model.every((audit) => waitsForNothing(audit, false))
      return [{ audits: model, readyAt: isSettledNow ? model.at(-1)!.finishedAt : overdueAt(model[0]!, epochEndsAt) }]
    }
    const overdue = (audit: SignedServiceAudit) => now >= overdueAt(audit, epochEndsAt)
    if (!model.some(overdue)) return []
    const waiting = model.filter((audit) => !overdue(audit) && !isAnswered(audit))
    const showsWaiting = (audit: SignedServiceAudit) => waiting.some((other) => (
      other.auditor === audit.auditor && other.kind !== audit.kind && other.serviceResults.some((row) => audit.serviceResults.some((own) => (
        own.agentId === row.agentId && normalized(own.serviceHash) === normalized(row.serviceHash)
      )))
    ))
    const isDue = (audit: SignedServiceAudit) => overdue(audit) || (isAnswered(audit) && !showsWaiting(audit))
    return [{ audits: withoutUnsentDiffs(model.filter(isDue), model.filter((audit) => !isDue(audit))), readyAt: overdueAt(model[0]!, epochEndsAt) }]
  })
}

/**
 * Whether `auditor` sends the bundle now. The author of its newest audit does; every hour it stays unsent, one more of
 * the others may: the other authors first, then the rest of `online` (the auditors in reach that hold the role).
 */
export function mayAuditorSend(bundle: { audits: ReadonlyArray<{ auditor: string }>; readyAt: number }, auditor: string, online: readonly string[], now: number): boolean {
  const authors = bundle.audits.map((audit) => audit.auditor).reverse()
  const order = [...new Set([...authors, ...online])].filter((entry) => online.includes(entry))
  const place = order.indexOf(auditor)
  return place === 0 || (place > 0 && now - bundle.readyAt >= place * SENDER_TURN_SECONDS)
}
