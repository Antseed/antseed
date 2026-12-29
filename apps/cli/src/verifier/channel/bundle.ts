import { VERIFIER_VERDICT } from '@antseed/node/payments'
import type { ModelAuditSellerResultV1 } from '../model-audit.js'
import type { ModuleReports } from '../module-reports.js'
import { epochReports, isDiffAnswered, isSettled, reportKey, voterOf, type EpochReport } from '../pending-confirmations.js'
import { normalized } from '../utils.js'
import { ANSWER_SECONDS, overdueAt, type SignedKbfAudit } from './reports.js'

/**
 * Which audits go through the auditor channel, and when they are sent. A model with a DIFF waits as a whole until another
 * auditor has answered it, so that a seller learns of a DIFF only once both reports are on-chain together. After a day,
 * or a day before the epoch ends, the first audit goes out alone and the confirmation takes place on-chain.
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
 * Tells of a model's seller whether two auditors other than `auditor` have settled it: before the audit with
 * `evidenceHash` was shared, or on-chain; by now without one. `reports` count lapsed audits too (`withChannelReports`).
 */
export function settledByOthers(
  auditor: string,
  { events: all, opinionEvents: events = all, payoutByAuditor, revoked }: Pick<ModuleReports, 'events' | 'opinionEvents' | 'payoutByAuditor' | 'revoked'>,
  evidenceHash?: string,
): (modelHash: string, seller: { agentId: bigint | string; serviceHash: string }) => boolean {
  const voter = payoutByAuditor.get(auditor) ?? auditor
  // On-chain reports first, then the channel's by the time they were shared.
  const shared = events.findIndex((event) => event.transactionHash === evidenceHash)
  const reports = epochReports((shared < 0 ? events : events.slice(0, shared)).filter((event) => voterOf(event) !== voter), { revoked })
  return (modelHash, { agentId, serviceHash }) => {
    const report = reports.get(reportKey(BigInt(agentId), serviceHash, modelHash))
    return report !== undefined && isSettled(report)
  }
}

/**
 * Whether two others had settled one of the audit's sellers before it. Such a third opinion is never sent, however early
 * it was decided: a late SAME would clear the DIFF that the two confirmed.
 */
export function isThirdOpinion(audit: SignedKbfAudit, reports: Parameters<typeof settledByOthers>[1]): boolean {
  const isSettledByOthers = settledByOthers(audit.auditor, reports, audit.evidenceHash)
  return audit.serviceResults.some((row) => isSettledByOthers(audit.modelHash, row))
}

/** Signed audits of one model that go out together, oldest first, and since when they are ready. */
export interface AuditBundle {
  audits: SignedKbfAudit[]
  readyAt: number
}

/**
 * The signed audits to send now, one bundle per model: all of a model's once each of their DIFFs is answered by `reports`
 * (the chain's and the channel's together); otherwise, once one is overdue, that one with every audit that waits for
 * nothing.
 */
export function auditsToSend(
  audits: readonly SignedKbfAudit[], reports: ReadonlyMap<string, EpochReport>, now: number, epochEndsAt: number,
): AuditBundle[] {
  const isAnswered = (audit: SignedKbfAudit) => audit.serviceResults.every((row) => {
    if (row.verdict !== VERIFIER_VERDICT.DIFF) return true
    const report = reports.get(reportKey(BigInt(row.agentId), row.serviceHash, audit.modelHash))
    return report !== undefined && isDiffAnswered(report, row.checks)
  })
  const models = new Map<string, SignedKbfAudit[]>()
  for (const audit of [...audits].sort((left, right) => left.finishedAt - right.finishedAt)) {
    const model = normalized(audit.modelHash)
    models.set(model, [...models.get(model) ?? [], audit])
  }
  return [...models.values()].flatMap((model) => {
    if (model.every(isAnswered)) return [{ audits: model, readyAt: model.at(-1)!.finishedAt }]
    const overdue = (audit: SignedKbfAudit) => now >= overdueAt(audit, epochEndsAt)
    if (!model.some(overdue)) return []
    return [{ audits: model.filter((audit) => overdue(audit) || isAnswered(audit)), readyAt: overdueAt(model[0]!, epochEndsAt) }]
  })
}

/**
 * Whether `auditor` sends the bundle now. The author of its newest audit does; every hour it stays unsent, one more of
 * the others may: the other authors first, then the rest of `online` (the auditors in reach that hold the role).
 */
export function mayAuditorSend(bundle: AuditBundle, auditor: string, online: readonly string[], now: number): boolean {
  const authors = bundle.audits.map((audit) => audit.auditor).reverse()
  const order = [...new Set([...authors, ...online])].filter((entry) => online.includes(entry))
  const place = order.indexOf(auditor)
  return place === 0 || (place > 0 && now - bundle.readyAt >= place * SENDER_TURN_SECONDS)
}
