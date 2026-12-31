import chalk from 'chalk'
import type { VerificationV2Suite } from '@antseed/node/payments'
import { withDeadlineFallback } from '../../../deadline.js'
import { heldForConfirmationRecheck, type EpochCell } from '../../../verifier/epoch-plan.js'
import type { UnsentItem } from '../../../verifier/epoch-submission-record.js'
import { isOutOfGas, readVerifierHealth, recordSubmitHealth, type SubmitReport, type VerifierHealthV1 } from '../../../verifier/health.js'
import type { ModelAuditLedgerV1, PreparedModelAudit, PreparedRowDecisionV1 } from '../../../verifier/model-audit.js'
import { normalized } from '../../../verifier/utils.js'
import { pendingTransactionCount, type SendLoopTally } from './submit-workflow.js'

/** What `submit` and `exchange` learn for the health snapshot (`verifier/health.ts`) while they go on. */
export interface SendHealth {
  report: SubmitReport
  /** Set once the signer is known; unset or null while one of its transactions may not be mined yet. */
  readBalance?: (() => Promise<bigint | null>) | undefined
}

/** Names the signer in the report and lets its balance be read once the command ends. */
export function reportSigner(health: SendHealth, suite: VerificationV2Suite, { address, source }: { address: string; source: string }): void {
  if (health.report.skipped) return
  health.report.auditorAddress = address
  health.report.auditorUsesBuyerIdentity = source === 'data-dir'
  // Whatever ends this command, and whatever an earlier one left: a transaction that is not mined has not paid its gas yet.
  health.readBalance = async () => (await pendingTransactionCount(suite, address, 0) === 0 ? suite.provider.getBalance(address) : null)
}

/** Sends one transaction of `address`, and keeps the balance reading right around it. */
export async function sendWithBalance<T extends { blockNumber: number | null }>(
  health: SendHealth, suite: VerificationV2Suite, address: string, send: () => Promise<T>,
): Promise<T> {
  // No balance is read between a send and its receipt: it could still hold the gas and end a gas alert.
  const { readBalance } = health
  health.readBalance = undefined
  const sent = await send().catch((error: unknown) => {
    if (isOutOfGas(error)) health.readBalance = readBalance
    throw error
  })
  const { blockNumber } = sent
  // At its block: an RPC node that is behind fails instead of answering with the balance from before the send.
  if (blockNumber !== null) health.readBalance = async () => suite.provider.getBalance(address, blockNumber)
  return sent
}

/** Records the report in the snapshot, with the signer's balance when it can be read. */
export async function recordSendHealth(evidenceDir: string, { report, readBalance }: SendHealth): Promise<void> {
  if (readBalance && !report.pendingTxCount) {
    report.ethBalanceWei = await withDeadlineFallback(() => readBalance().catch(() => null), BALANCE_READ_TIMEOUT_MS, null)
  }
  await recordSubmitHealth(evidenceDir, report)
}

/** `recheckStuckSubmitOnIdle` on the snapshot of `evidenceDir`. */
export async function recheckStuckSubmit(evidenceDir: string, report: SubmitReport, suite: VerificationV2Suite, settleMs?: number): Promise<void> {
  if (report.skipped) return
  await recheckStuckSubmitOnIdle({
    health: await readVerifierHealth(evidenceDir), report, checkPending: (auditor) => pendingTransactionCount(suite, auditor, settleMs),
  })
}

/**
 * Models with a result this submit holds back: every held row, and every item the submission record keeps as outstanding,
 * which also has the audits that need a newer one (`superseded`).
 */
export function modelsHeldBack(
  decisions: ReadonlyArray<Pick<PreparedRowDecisionV1, 'model' | 'decision'>>, outstanding: ReadonlyArray<Pick<UnsentItem, 'model'>>,
): string[] {
  return [...new Set([...decisions.filter((row) => row.decision === 'held'), ...outstanding].map(({ model }) => model))]
}

/** Whether a submit with nothing to send has none because this epoch's results are on-chain already, not held or missing. */
export function everythingOnChain(heldModels: readonly string[], submittedAudits: number, modelsOnChain: number): boolean {
  return heldModels.length === 0 && submittedAudits + modelsOnChain > 0
}

/**
 * Models still waiting to be submitted in this epoch: prepared audits whose current evidence hash is not
 * confirmed submitted in the ledger (so recovering an older tx keeps newer evidence pending), plus held models.
 */
export function unsubmittedModelsFor(
  toSubmit: ReadonlyArray<{ audit: Pick<PreparedModelAudit, 'key' | 'model' | 'evidenceHash'> }>,
  ledger: Pick<ModelAuditLedgerV1, 'models'>,
  heldModels: readonly string[],
): string[] {
  return [...new Set([
    ...toSubmit
      .filter(({ audit }) => {
        const entry = ledger.models[audit.key]
        return !(entry?.status === 'submitted' && normalized(entry.evidenceHash) === normalized(audit.evidenceHash))
      })
      .map(({ audit }) => audit.model),
    ...heldModels,
  ])]
}

export function warnRollover(text: string): void {
  console.warn(chalk.yellow(text))
}

/** A submit with nothing to send: only a transaction found mined now says that sending works again. */
export function applyNothingToSend(report: SubmitReport, { minedNow, onChain }: { minedNow: boolean; onChain: boolean }): void {
  report.sent = minedNow
  report.idle = !minedNow
  report.epochOnChain = onChain
}

/** Copies a send loop's outcome into the health report. */
export function applySendTallyToReport(
  report: SubmitReport,
  tally: Pick<SendLoopTally, 'submitted' | 'recovered' | 'rerun' | 'failures'>,
  toSubmit: ReadonlyArray<{ audit: Pick<PreparedModelAudit, 'key' | 'model' | 'evidenceHash'> }>,
  ledger: Pick<ModelAuditLedgerV1, 'models'>,
  heldModels: readonly string[],
): void {
  report.errors.push(...tally.failures)
  report.sent = tally.submitted + Math.max(0, tally.recovered - tally.rerun) > 0
  // Every audit was held, so nothing was tried.
  report.idle = !report.sent && report.errors.length === 0
  report.unsubmittedModels = unsubmittedModelsFor(toSubmit, ledger, heldModels)
}

/** How long a balance reading that only feeds alerts may hold up a submit. */
const BALANCE_READ_TIMEOUT_MS = 5_000

/** Declining the interactive submission prompt is an operator choice, not a verifier failure. */
export class SubmissionCancelledError extends Error {
  constructor() {
    super('submission cancelled')
    this.name = 'SubmissionCancelledError'
  }
}

/** Records a thrown command error into `report`; user cancellations preserve the prior submit state. */
export function recordSubmitCatch(report: SubmitReport, error: unknown): void {
  if (error instanceof SubmissionCancelledError) report.skipped = true
  else report.errors.push({ stage: 'other', error })
}

/**
 * Only standard unscoped submits (or child submits spawned by `verifier watch`) update `health.json`,
 * so `--dry-run`, `--run-id`, `--auditor`, or manual `--keystore` runs never
 * overwrite watch's shared status or confirmation countdown.
 */
export function shouldRecordSubmitHealth(input: {
  dryRun?: boolean
  runId?: string
  auditor?: string
  keystore?: string
  fromWatch?: boolean
}): boolean {
  if (input.dryRun || input.runId || input.auditor?.trim()) return false
  if (input.keystore?.trim() && !input.fromWatch) return false
  return true
}

/**
 * When a previous submit left a transaction stuck (also with an RPC error since) and this one has nothing to send (no completed run yet, or only held
 * results), recheck the sender's pending nonce read-only so the incident clears once the transaction mines or drops. A
 * snapshot that does not name the sender leaves the incident to the next real submit.
 */
export async function recheckStuckSubmitOnIdle(input: {
  health: VerifierHealthV1 | null
  report: SubmitReport
  checkPending: (auditor: string) => Promise<number | null>
}): Promise<void> {
  const previous = input.health?.submit
  if (!previous?.pendingTxCount || (previous.kind !== 'stuck_tx' && previous.kind !== 'rpc_error')) return
  input.report.idle = true
  if (!previous.pendingTxFrom) return
  const stillPending = await input.checkPending(previous.pendingTxFrom)
  if (stillPending === 0) {
    input.report.pendingTxCount = 0
    input.report.stuckCleared = true
  } else if (stillPending !== null && stillPending > 0) {
    input.report.pendingTxCount = stillPending
  }
}

/** The DIFF confirmations that ended UNDETERMINED and wait for their re-check (`heldForConfirmationRecheck`), so are not submitted yet. */
export function confirmationsHeldForRecheck(cells: Iterable<Pick<EpochCell, 'model' | 'peerId' | 'state' | 'action' | 'result' | 'attempts'>>): UnsentItem[] {
  return [...cells].filter(heldForConfirmationRecheck).map(({ model, peerId }) => ({
    model, detail: `${model} ${peerId.slice(0, 12)}: confirmation held for its re-check`,
  }))
}
