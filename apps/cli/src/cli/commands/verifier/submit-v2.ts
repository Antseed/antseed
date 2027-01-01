import chalk from 'chalk'
import { getAddress, type AbstractSigner } from 'ethers'
import { fetchIpfsText } from '@antseed/model-verifier'
import {
  AUDITOR_ROLE, INTEGRITY_CHECK_BITS, type IntegrityServiceResult, type KbfV2ServiceResult, type VerificationV2Suite, type VerifierVerdict,
} from '@antseed/node/payments'
import type { AntseedConfig } from '../../../config/types.js'
import { readAuditWindow } from '../../../verifier/audit-window.js'
import { readVerifierRunManifest, type VerifierRunManifestV1 } from '../../../verifier/audit-artifacts.js'
import { loadEpochState } from '../../../verifier/epoch-plan.js'
import { closeFinishedWindowsRecovering } from '../../../verifier/first-look-recovery.js'
import {
  modelAuditEvidencePath, modelAuditLedgerPath, prepareModelAudits, readModelAuditLedger, resultTimeKey, writeModelAuditEvidence, writeModelAuditLedger,
  type AuditPublicationV1, type ModelAuditLedgerEntryV1, type ModelAuditLedgerV1, type PreparedModelAudit, type PreparedRowDecisionV1,
} from '../../../verifier/model-audit.js'
import { confirmationHoldReason, confirmationTurnKey, confirmationsHoldingSubmit } from '../../../verifier/confirmation-hold.js'
import { chainNow } from '../../../verifier/chain-clock.js'
import { DIFF_HOLD_EPOCHS } from '../../../verifier/diff-hold.js'
import { writeEpochOverview } from '../../../verifier/epoch-overview.js'
import { dryRunPreparedPath, markDryRunPreparing, recordSubmitOutcome, writeDryRunPrepared, type CoveredRun, type UnsentItem } from '../../../verifier/epoch-submission-record.js'
import { ChainUnreadableError } from '../../../verifier/errors.js'
import { earliestConfirmation, warnUnsentPreviousEpoch, type ConfirmationScan, type SubmitReport } from '../../../verifier/health.js'
import { configuredVerifierModels, verifierModelServices } from '../../../verifier/model-config.js'
import { readModuleReports, type ModuleReports } from '../../../verifier/module-reports.js'
import { VERDICT_NAMES, disputedSellers, dropSettledConfirmations, firstConfirmationEnd, ownResultTallies } from '../../../verifier/pending-confirmations.js'
import { createPublishedFlagReader } from '../../../verifier/same-check.js'
import type { TestTimingConfig } from '../../../verifier/test-timing.js'
import { prepareBilling, recheckBilling, sendBilling } from '../../../verifier/publish/billing.js'
import { prepareKbfV2, recheckKbfV2, sendKbfV2 } from '../../../verifier/publish/kbf-v2.js'
import { confirmationTurns, moduleGuards } from '../../../verifier/publish/module-guards.js'
import { projectBilling, projectModel } from '../../../verifier/publish/projection.js'
import type { DroppedRow, ModuleGuards } from '../../../verifier/publish/v2-common.js'
import { v2ConfiguredSources, type V2ReportSource } from '../../../verifier/run-chain.js'
import { isLocalUrl } from '../../../verifier/test-publication.js'
import { needsChannel } from '../../../verifier/channel/bundle.js'
import type { HeldAudit } from '../../../verifier/channel/own-state.js'
import { ANSWER_SECONDS, ONLINE_SECONDS, auditKind, hasLapsed, overdueAt, withChannelReports, type ServiceAuditKind } from '../../../verifier/channel/reports.js'
import type { ChannelView } from '../../../verifier/channel/view.js'
import { DamagedFileError } from '../../../verifier/atomic-files.js'
import { asError, normalized } from '../../../verifier/utils.js'
import { requireCryptoConfig } from '../../payment-utils.js'
import {
  applyNothingToSend, applySendTallyToReport, everythingOnChain, modelsHeldBack, recheckStuckSubmit, sendWithBalance, unsubmittedModelsFor, warnRollover, type SendHealth,
} from './submit-health.js'
import {
  emptySendLoopTally, epochSubmissionManifest, pendingTransactionCount, publish, sendModelAudits, validateRunEpoch,
  type EpochWindow, type PublicationTarget, type SendLoopTally,
} from './submit-workflow.js'

/**
 * What `verifier submit` does. The model verdicts of the current epoch's runs go to the KBF V2 audits and, where the
 * billing audits are configured, the same runs' billing verdicts go to them; both contracts take the current epoch only.
 * Each contract has its own evidence documents and its own ledger, so one never hides the other. With `runId`, only that
 * run is submitted.
 *
 * Every transaction is prepared first; with `confirm`, it lists them and asks once before any is sent. They are sent KBF V2
 * first, then billing. The rows go through their contract's guards (`moduleGuards`) when they are prepared, and again on
 * reports read right before each send. What a submit leaves unsent of the current epoch is recorded, so the next epoch's
 * first submit says it.
 */
export interface SubmitV2Input {
  config: AntseedConfig
  suite: VerificationV2Suite
  evidenceDir: string
  banksDir: string
  /** Optional data dir for persisting the incremental chain event cache. */
  dataDir?: string
  address: string
  signer: AbstractSigner | null
  rpcUrl?: string
  testTiming: TestTimingConfig | null
  /** IPFS publication; null when off (a DIFF or a billing FAULT is then held). */
  target: PublicationTarget | null
  /** The only gateway other auditors' evidence is read from; the public ones when unset. */
  ipfsGateway?: string | undefined
  dryRun: boolean
  runId?: string
  /** Pre-resolved epoch window and submission source (when `submit.ts` checked for completed runs before unlocking credentials). */
  prefetched?: { window: EpochWindow; submission: V2SubmissionSource }
  /** What the auditor channel says (`loadChannelView`); absent or null, everything goes out as if there were none. */
  channel?: ChannelView | null
  /** Asked once with the number of transactions, right after they are listed and before any is sent; it throws to cancel. */
  confirm?: (count: number) => Promise<void>
  /** Delay between the two pending-nonce reads (`pendingTransactionCount`); tests override to 0. */
  pendingTxSettleMs?: number
  /** Filled in for the health snapshot; the caller records it. */
  health?: SendHealth | undefined
}

/** What one submit sends: its manifest and the runs it holds. */
export interface V2SubmissionSource {
  manifest: VerifierRunManifestV1
  runIds: string[]
  /** The runs as this submit read them: a run that is going on adds models to its manifest. */
  runs: CoveredRun[]
  /** Results the epoch still holds for a later submit (a confirmation waiting for its re-check). */
  held: UnsentItem[]
}

/**
 * The current epoch's runs merged, or null when none completed. With `runId`, that run alone, and only when it is a
 * completed run of the current epoch on the on-chain clock: a missing or other run is an error, and no other run is read.
 */
export async function v2SubmissionSource(input: {
  evidenceDir: string
  window: EpochWindow
  testTiming: TestTimingConfig | null
  runId?: string
}): Promise<V2SubmissionSource | null> {
  let source: V2SubmissionSource | null
  if (input.runId) {
    const manifest = await readVerifierRunManifest(input.evidenceDir, input.runId)
    if (manifest.state === 'running') throw new Error(`run ${manifest.runId} has not completed yet`)
    source = { manifest, runIds: [manifest.runId], runs: [manifest], held: [] }
  } else {
    source = await epochSubmissionManifest(input.evidenceDir, input.window.epoch, input.testTiming)
  }
  if (source) validateRunEpoch(source.manifest, input.window)
  return source
}

export interface SubmitV2Result {
  /** What the KBF V2 sends did; null when there was nothing to send. */
  tally: SendLoopTally | null
  /** What the billing sends did; empty when there was nothing to send. */
  billing: SendLoopTally[]
  /** Prepared results the guards left out. */
  dropped: Array<DroppedRow & { model: string; audit: V2ReportSource['label'] }>
}

function deferredTally(unsent: readonly UnsentItem[]): SendLoopTally {
  return { ...emptySendLoopTally(), failed: unsent.length, deferred: unsent.length, unsent: [...unsent] }
}

/** A run that waited less than the rules is never submitted off a local fork, whatever the config says now. */
export function refuseShortenedRuns(manifest: VerifierRunManifestV1, input: Pick<SubmitV2Input, 'config' | 'rpcUrl' | 'testTiming'>): void {
  if (input.testTiming || !manifest.testTiming) return
  const { rpcUrl } = requireCryptoConfig(input.config, input.rpcUrl ? { rpcUrl: input.rpcUrl } : {})
  if (isLocalUrl(rpcUrl)) return
  throw new Error(`run ${manifest.runId} waited less than the audit rules (verifier.testTiming), so it is submitted only to a local fork: `
    + `the chain RPC must be on this machine (127.0.0.1 or localhost), not ${new URL(rpcUrl).host}`)
}

/** What became of one model audit on one contract, as a dry run's record reads it. */
interface ModelOutcome {
  model: string
  sent: ReadonlyArray<{ agentId: bigint; serviceHash: string; verdict?: VerifierVerdict }>
  dropped: readonly DroppedRow[]
  /** Why the contract takes nothing at all, when no row was dropped for it. */
  none: string | null
}

/**
 * Shared preflight for both the `verifier submit` command (which prepares before unlocking a
 * keystore) and direct `submitV2` calls: reads the current epoch, warns once about unsent runs from
 * the previous epoch when `runId` is omitted, reads the epoch's start and end, and loads the submission source.
 */
export async function prepareV2Submission(input: {
  suite: VerificationV2Suite
  evidenceDir: string
  testTiming?: TestTimingConfig | null
  runId?: string
  report?: SubmitReport | undefined
}): Promise<{ window: EpochWindow; submission: V2SubmissionSource | null }> {
  const { suite, evidenceDir, testTiming, runId, report } = input
  const epoch = await suite.registry.currentEpoch()
  if (!runId) {
    // A dry or scoped submit prints the warning without writing health.json or using it up for the watch.
    const lost = await warnUnsentPreviousEpoch(evidenceDir, epoch, warnRollover, report?.skipped ? async () => false : undefined)
    if (report && !report.skipped) report.unsentPreviousEpoch = lost
  }
  const [epochStartedAt, epochEndsAt] = (await Promise.all([
    suite.registry.epochStartTime(epoch),
    suite.registry.epochStartTime(epoch + 1n),
  ])).map(Number) as [number, number]
  const window: EpochWindow = { epoch, startedAt: epochStartedAt, endsAt: epochEndsAt }
  if (report) Object.assign(report, { epoch: { epoch: epoch.toString(), endsAt: epochEndsAt }, runsReadAt: Date.now() })
  const submission = await v2SubmissionSource({
    evidenceDir, window, testTiming: testTiming ?? null, ...(runId ? { runId } : {}),
  })
  return { window, submission }
}

/** What a dry run prepared, after the guards: a row the preparation would send is sent, or has the reason it is left out. */
export function decisionsAfterGuards(
  decisions: readonly PreparedRowDecisionV1[], outcomes: readonly ModelOutcome[],
): { decisions: PreparedRowDecisionV1[]; alreadyOnChain: Array<{ model: string; count: number }> } {
  const decisionOf = (drop: DroppedRow): PreparedRowDecisionV1['decision'] => (
    drop.code === 'superseded' || drop.code === 'already-on-chain' ? drop.code : drop.held ? 'held' : 'excluded'
  )
  // Index outcomes once by normalized model so visiting each decision is O(1).
  const byModel = new Map<string, { sent: Map<string, VerifierVerdict | undefined>; dropped: Map<string, DroppedRow>; none: string | null }>()
  for (const outcome of outcomes) {
    const modelKey = normalized(outcome.model)
    let index = byModel.get(modelKey)
    if (!index) {
      index = { sent: new Map(), dropped: new Map(), none: null }
      byModel.set(modelKey, index)
    }
    for (const entry of outcome.sent) index.sent.set(resultTimeKey(entry.agentId, entry.serviceHash), entry.verdict)
    for (const drop of outcome.dropped) {
      const rowKey = resultTimeKey(drop.agentId, drop.serviceHash)
      if (!index.dropped.has(rowKey)) index.dropped.set(rowKey, drop)
    }
    if (index.none === null && outcome.none !== null) index.none = outcome.none
  }
  const decided = decisions.map((row): PreparedRowDecisionV1 => {
    if (row.decision !== 'send' || row.agentId === null || row.serviceHash === null) return row
    const index = byModel.get(normalized(row.model))
    if (!index) return row
    const key = resultTimeKey(BigInt(row.agentId), row.serviceHash)
    if (index.sent.has(key)) {
      const sentVerdict = index.sent.get(key)
      const projected = sentVerdict !== undefined ? VERDICT_NAMES[sentVerdict] ?? null : null
      if (projected !== null && projected !== row.verdict) {
        return { ...row, verdict: projected, localVerdict: row.verdict }
      }
      return row
    }
    const drop = index.dropped.get(key)
    if (drop) return { ...row, decision: decisionOf(drop), reasonCode: drop.code }
    return index.none !== null ? { ...row, decision: 'excluded', reasonCode: index.none } : row
  })
  const counts = new Map<string, number>()
  for (const row of decided) if (row.decision === 'already-on-chain') counts.set(row.model, (counts.get(row.model) ?? 0) + 1)
  return { decisions: decided, alreadyOnChain: [...counts].map(([model, count]) => ({ model, count })) }
}

/**
 * One decision per row over both contracts' preparations: sent when either takes it, else the decision that keeps it
 * closest to a send (held first).
 */
export function mergeDecisions(lists: ReadonlyArray<ReturnType<typeof decisionsAfterGuards>>): ReturnType<typeof decisionsAfterGuards> {
  const order: Array<PreparedRowDecisionV1['decision']> = ['send', 'held', 'superseded', 'already-on-chain', 'excluded']
  const merged = new Map<string, PreparedRowDecisionV1>()
  for (const { decisions } of lists) {
    for (const row of decisions) {
      const key = JSON.stringify([normalized(row.model), row.peerId, row.service, row.auditId, row.reportKey, row.evidenceHash])
      const current = merged.get(key)
      if (!current || order.indexOf(row.decision) < order.indexOf(current.decision)) merged.set(key, row)
    }
  }
  const decisions = [...merged.values()]
  const counts = new Map<string, number>()
  for (const row of decisions) if (row.decision === 'already-on-chain') counts.set(row.model, (counts.get(row.model) ?? 0) + 1)
  return { decisions, alreadyOnChain: [...counts].map(([model, count]) => ({ model, count })) }
}

/**
 * The ledger key (and evidence path) a model audit is recorded under. Which results are sent depends on the chain, so the
 * same epoch submission can send a model more than once. A key whose audit is already submitted with other evidence is
 * kept as it is, and the next audit gets `<key>~2`, `<key>~3`, ...: its audit times are still needed (`sentAuditTimes`).
 * An unfinished attempt keeps its key, and `earlierAttemptToCheck` looks for it on the chain first.
 */
export function withLedgerKey(
  audit: PreparedModelAudit, ledger: { models: Readonly<Record<string, Pick<ModelAuditLedgerEntryV1, 'status' | 'evidenceHash'>>> },
  evidenceDir: string, runId: string,
  /** The contract's suffix for evidence file names (`prepareModelAudits`). */
  evidenceSuffix = '',
): PreparedModelAudit {
  let key = audit.key
  for (let attempt = 2; ; attempt += 1) {
    const previous = ledger.models[key]
    if (!previous || previous.status !== 'submitted' || normalized(previous.evidenceHash) === normalized(audit.evidenceHash)) break
    key = `${audit.key}~${attempt}`
  }
  return key === audit.key ? audit : { ...audit, key, evidencePath: modelAuditEvidencePath(evidenceDir, runId, `${key}${evidenceSuffix}`) }
}

/** Billing evidence files are named apart from KBF V2's: both contracts' audits of a run share a directory. */
const BILLING_EVIDENCE_SUFFIX = ' billing'

/** One contract's audit ready to send: its rows are fixed, and its last read and its send know them. */
interface ReadyItem<Label extends V2ReportSource['label'], Row> {
  label: Label
  audit: PreparedModelAudit
  results: readonly Row[]
  /** The rows as `printPrepared` lists them. */
  rows: string
  /** Of a billing audit: the FAULTs (`resultTimeKey`) that need no second auditor, so nothing waits for them. */
  provenAlone?: ReadonlySet<string>
  /** Of a billing audit for `exchange`: the results (`resultTimeKey`) with a DIFF in its evidence that is still to be shared. */
  unsharedDiffs?: ReadonlySet<string>
  recheck: (audit: PreparedModelAudit) => Promise<string | null>
  send: (audit: PreparedModelAudit, evidenceUri: string) => Promise<{ transactionHash: string; blockNumber: number | null }>
}

/** An audit ready to send, or to be shared in the auditor channel first. */
export type PreparedItem<K extends ServiceAuditKind = ServiceAuditKind> = {
  kbf: ReadyItem<'KBF V2', KbfV2ServiceResult>
  billing: ReadyItem<'billing', IntegrityServiceResult>
}[K]

/** Everything one contract takes of one epoch's runs. */
interface Batch {
  label: V2ReportSource['label']
  /** The contract's reports alone. */
  source: V2ReportSource
  /** The reports it was prepared on, the auditor channel's included. */
  reports: ModuleReports
  submission: V2SubmissionSource
  epoch: bigint
  epochStartedAt: number
  ledgerPath: string
  ledger: ModelAuditLedgerV1
  items: PreparedItem[]
  prepared: PreparedModelAudit[]
  /** What the preparation alone decided; `decided` has the guards' decisions too. */
  decisions: readonly PreparedRowDecisionV1[]
  decided: ReturnType<typeof decisionsAfterGuards>
  /** Audits the contract refused as a whole (the epoch moved on, or the role is gone): each one fails the submit. */
  refused: UnsentItem[]
  /** Earlier attempts found on the chain (`recoverUnqueued`). */
  recovered: number
  /** Why the contract takes no audit of the epoch any more, or null; read right before anything is public. */
  closed: () => Promise<string | null>
  /** Records what stays unsent. */
  leaveUnsent: (items: readonly UnsentItem[]) => void
}

export async function submitV2(input: SubmitV2Input): Promise<SubmitV2Result> {
  const { suite, evidenceDir, address } = input
  const signer = input.dryRun ? null : input.signer
  if (!input.dryRun && !signer) throw new Error('a signer is required to submit')
  const result: SubmitV2Result = { tally: null, billing: [], dropped: [] }
  const health: SendHealth = input.health ?? { report: { errors: [] } }
  const { report } = health
  await suite.assertWiring()
  await suite.refreshAuditorRegistry?.()

  const { window, submission } = input.prefetched ?? await prepareV2Submission({
    suite, evidenceDir, testTiming: input.testTiming, report, ...(input.runId ? { runId: input.runId } : {}),
  })
  if (!submission) {
    console.log(chalk.dim('Nothing to submit: no verifier run completed this epoch yet.'))
    return result
  }
  const { manifest, runIds, runs } = submission
  refuseShortenedRuns(manifest, input)

  // Live submissions require a role on one of the contracts; fail loudly before marking any runs covered. An auditor
  // with the integrity role alone sends no KBF V2 audit.
  const holds = (role: number) => suite.auditorRegistry.canActAt(address, window.epoch, role)
  const billingOnly = !await holds(AUDITOR_ROLE.KBF) && suite.integrity !== null && await holds(AUDITOR_ROLE.INTEGRITY)
  if (!input.dryRun && !billingOnly && !await holds(AUDITOR_ROLE.KBF)) {
    throw new Error(`${address} does not hold the KBF${suite.integrity ? ' or integrity' : ''} auditor role in epoch ${window.epoch}`)
  }

  // What this submit leaves unsent of the epoch (`recordSubmitOutcome`).
  const unsent: UnsentItem[] = [...submission.held]
  assertChannelRebuilt(input.channel, await chainNow(suite.provider))
  const held = heldModels(input.channel, await chainNow(suite.provider), window.endsAt)
  const { batches, kbfReports: reports, kbfError, failed, refreshConfirmations } = await prepareEpoch(input, {
    submission, window, billingOnly, skipModels: held, leaveUnsent: (items) => unsent.push(...items), result,
  })
  unsent.push(...await holdForChannel(input, { batches, held, failed, epochEndsAt: window.endsAt }))

  const heldBack = modelsHeldBack(batches.flatMap(({ decisions }) => decisions), unsent)
  // What a contract still takes is not known when its audits could not be prepared: the last known models stay.
  const unsubmitted = () => (failed.size > 0 ? undefined : [...new Set(batches.flatMap(({ items, ledger }) => unsubmittedModelsFor(items, ledger, heldBack)))])
  Object.assign(report, { unsubmittedModels: unsubmitted() })
  report.errors.push(...batches.flatMap(({ refused }) => refused.map(({ model, detail }) => ({ stage: 'other' as const, model, error: new Error(detail) }))))
  if (input.dryRun) {
    printPrepared(batches)
    // What the preparation decided, row by row, for a dry-run report. Best effort: a failed write only warns.
    try {
      const decided = mergeDecisions(batches.map((batch) => batch.decided))
      await writeDryRunPrepared(evidenceDir, manifest.epoch, { runIds, ...decided })
    } catch (error) {
      console.warn(chalk.yellow(`Could not write what this dry run prepared: ${asError(error).message}`))
    }
  } else {
    const due = batches.filter((batch) => batch.items.length > 0)
    if (due.length > 0 && input.confirm) {
      printPrepared(due)
      await input.confirm(due.reduce((count, batch) => count + batch.items.length, 0))
    }
    const uploads = new Map<string, Promise<AuditPublicationV1>>()
    let halted = due.length > 0 ? await pendingTransactionReason(suite, await signer!.getAddress(), input.pendingTxSettleMs, report) : null
    for (const batch of batches) {
      const { label, items, refused, recovered, leaveUnsent } = batch
      if (items.length === 0 && refused.length === 0 && recovered === 0) continue
      const before = halted
      const tally = items.length === 0 ? emptySendLoopTally()
        : before ? deferredTally(items.map(({ audit }) => ({ model: audit.model, detail: `${audit.key}: ${before}` }))) : await sendBatch({ ...input, health }, batch, uploads)
      // Halted, nothing was tried: the report has the reason already.
      if (items.length > 0 && !before) {
        const sent = report.sent === true
        applySendTallyToReport(report, tally, items, batch.ledger, heldBack)
        if (sent) Object.assign(report, { sent, idle: false })
      }
      if (recovered > 0) Object.assign(report, { sent: true, idle: false })
      leaveUnsent(tally.unsent.map((item) => (label === 'billing' ? { ...item, detail: `billing: ${item.detail}` } : item)))
      tally.failed += refused.length
      tally.unsent.push(...refused)
      tally.recovered += recovered
      if (label === 'billing') result.billing.push(tally)
      else result.tally = tally
      // Nothing goes out behind an unmined transaction, on either contract.
      if (!before && tally.notMined > 0) halted = 'not sent after an unmined transaction'
      const deferred = halted && !before ? tally.deferred + batches.slice(batches.indexOf(batch) + 1).reduce((count, next) => count + next.items.length, 0) : 0
      if (deferred > 0) {
        console.warn(chalk.yellow(`${deferred} audit(s) were not sent after the unmined transaction; the next submit or watch tick sends them.`))
      }
    }
    Object.assign(report, { unsubmittedModels: unsubmitted() })
    if (due.length === 0 && !report.sent && report.errors.length === 0 && failed.size === 0) {
      const { alreadyOnChain } = mergeDecisions(batches.map((batch) => batch.decided))
      applyNothingToSend(report, { minedNow: false, onChain: everythingOnChain(heldBack, 0, alreadyOnChain.length) })
    }
    if (report.idle) await recheckStuckSubmit(evidenceDir, report, suite, input.pendingTxSettleMs)
    await recordSubmitOutcome(evidenceDir, manifest.epoch, runIds, unsent, { runs })
    // Without a new reading the last known deadline stays.
    if (input.health && report.sent) await refreshConfirmations().catch(() => undefined)
    for (const batch of batches) await printConfirmations(input, batch)
  }

  try {
    const path = await writeEpochOverview(evidenceDir, manifest.epoch, undefined, reports ? disputedSellers(reports.reports) : new Set())
    if (path) console.log(chalk.cyan(`Epoch overview (all runs this epoch): ${path}`))
  } catch (error) {
    console.warn(chalk.yellow(`Could not write the epoch overview: ${asError(error).message}`))
  }
  // The billing audits went out without KBF V2's: the submit still ends as the failure it is.
  if (kbfError !== undefined) throw kbfError
  if (input.dryRun) console.log(chalk.dim('Dry run complete; nothing was published or sent.'))
  return result
}

/**
 * Takes out of `batches` the models that go to the other auditors first (`splitForChannel`), on both contracts, and the
 * audits that wait for the other contract's (`waitingForOther`). Returns what stays unsent.
 */
async function holdForChannel(input: SubmitV2Input, of: {
  batches: readonly Batch[]; held: ReadonlySet<string>; failed: ReadonlySet<ServiceAuditKind>; epochEndsAt: number
}): Promise<UnsentItem[]> {
  const { shared } = await splitForChannel(of.batches.flatMap(({ items }) => items), input.channel, of.epochEndsAt, input.suite)
  const models = new Set([...of.held, ...shared.map(({ audit }) => audit.model)])
  for (const model of models) {
    console.log(chalk.cyan(`${model}: goes to the other auditors first; \`antseed verifier exchange\` (every 10 minutes under \`verifier watch\`) sends it once it is answered, or within a day`))
  }
  const unsent = [...models].map((model): UnsentItem => ({ model, detail: `${model}: shared with the other auditors, not sent yet` }))
  for (const batch of of.batches) {
    batch.items = batch.items.filter((item) => !shared.includes(item))
    // The findings that were prepared are shared by now, or need not be.
    const { waiting } = await waitingForOther(input, batch.items, of.epochEndsAt, async (kind) => (of.failed.has(kind) ? null : []))
    unsent.push(...[...waiting].map(([{ audit }, detail]) => ({ model: audit.model, detail })))
    batch.items = batch.items.filter((item) => !waiting.has(item))
  }
  return unsent
}

/**
 * Those of one contract's `items` that wait for the other contract, each with why. An audit's evidence shows everything its
 * auditor found on its sellers. So while the channel works, one that shows a finding for the other contract stays here until
 * that contract's audits (`preparedOf`, null when they can't be prepared) leave no such finding to share: it is shared by
 * then, or has nothing to wait for. Like a finding of its own, it holds nothing in the last day of the epoch.
 *
 * Billing audits are shared first and don't wait for a DIFF that is still to be shared, or both would wait for ever: those
 * that show one are in `unsharedDiffs`, each with the results (`resultTimeKey`) that have it.
 */
async function waitingForOther<Item extends PreparedItem>(
  input: Pick<SubmitV2Input, 'suite' | 'channel'>, items: readonly Item[], epochEndsAt: number,
  preparedOf: (kind: ServiceAuditKind, models: ReadonlySet<string>) => Promise<readonly PreparedItem[] | null>,
): Promise<{ waiting: Map<Item, string>; unsharedDiffs: Map<Item, Set<string>> }> {
  const waiting = new Map<Item, string>()
  const unsharedDiffs = new Map<Item, Set<string>>()
  const found = { waiting, unsharedDiffs }
  if (!input.channel?.usable) return found
  const now = await chainNow(input.suite.provider)
  if (now >= epochEndsAt - ANSWER_SECONDS) return found
  const showing: Array<{ item: Item; findings: Set<string> }> = []
  for (const item of items) {
    const findings = await findingsForOther(input.suite, item)
    if (findings.size > 0) showing.push({ item, findings })
  }
  if (showing.length === 0) return found
  const other = auditKind(showing[0]!.item) === 'kbf' ? 'billing' : 'kbf'
  const prepared = await preparedOf(other, new Set(showing.map(({ item }) => item.audit.model.toLowerCase())))
  for (const { item: { audit }, item, findings } of showing) {
    if (!prepared) {
      waiting.set(item, `${other === 'kbf' ? 'billing: ' : ''}${audit.key}: its evidence shows a finding for the ${AUDITS_OF[other]}, which can't be prepared now, so it waits`)
      continue
    }
    const unshared = prepared.filter((entry) => normalized(entry.audit.modelHash) === normalized(audit.modelHash))
      .flatMap(rowsToAnswer)
      .filter((row) => row.verdict === 'DIFF' && needsChannel([row], now, epochEndsAt))
      .map((row) => resultTimeKey(BigInt(row.agentId), row.serviceHash)).filter((key) => findings.has(key))
    if (unshared.length === 0) continue
    if (other === 'kbf') unsharedDiffs.set(item, new Set(unshared))
    else waiting.set(item, `${audit.key}: its evidence shows a FAULT, so it waits until the billing audit is shared`)
  }
  for (const reason of waiting.values()) console.log(chalk.cyan(reason))
  return found
}

const AUDITS_OF: Readonly<Record<ServiceAuditKind, string>> = { kbf: 'model audits', billing: 'billing audits' }

/** The sent results (`resultTimeKey`) of an audit whose evidence shows a finding with a penalty that is the other contract's. */
async function findingsForOther(suite: VerificationV2Suite, { label, audit, results }: PreparedItem): Promise<Set<string>> {
  const { integrity: billing } = suite
  if (!billing) return new Set()
  // Any finding may have a penalty while that can't be read.
  const checks = label === 'billing' ? [] : await billing.checkConfigs().catch(() => INTEGRITY_CHECK_BITS.map(() => ({ enabled: true, penaltyBps: 1, requiredReports: 2 })))
  return new Set(results.map((row) => resultTimeKey(row.agentId, row.serviceHash)).filter((key) => {
    const readings = audit.readings?.[key]
    if (!readings) return false
    return label === 'billing' ? projectModel(readings).checks !== 0 : projectBilling({ ...readings, checks }).fault !== 0
  }))
}

/**
 * One contract's audits of the epoch's runs that can go out now, for `exchange`: closes finished audit windows, takes the
 * rows through the guards and writes nothing else. `skipModels` (lower case) are left alone. Without those that wait for
 * the other contract (`waitingForOther`), where the billing audits in `billingToShare` (evidence hashes) count as shared: the
 * model audits are shared together with them. Beside them, the results left out because they settle nothing about the
 * report they were to confirm, and the models with a result that is held back or left for later.
 */
export async function prepareV2Audits<K extends ServiceAuditKind>(
  kind: K,
  input: Omit<SubmitV2Input, 'prefetched' | 'confirm'>,
  { window, submission }: { window: EpochWindow; submission: V2SubmissionSource },
  skipModels: ReadonlySet<string>,
  billingToShare: ReadonlySet<string> = new Set(),
): Promise<{ items: Array<PreparedItem<K>>; undecided: SubmitV2Result['dropped']; heldModels: string[] }> {
  const prepare = async (only: ServiceAuditKind, skip: ReadonlySet<string>) => {
    const result: SubmitV2Result = { tally: null, billing: [], dropped: [] }
    const unsent: UnsentItem[] = [...submission.held]
    // The other contract's audits are only looked at: they say nothing for the health snapshot.
    const { batches } = await prepareEpoch(only === kind ? input : { ...input, health: undefined }, {
      submission, window, billingOnly: false, only, skipModels: skip, leaveUnsent: (items) => unsent.push(...items), result,
    })
    return {
      prepared: batches.flatMap(({ items }) => items), dropped: result.dropped,
      heldModels: modelsHeldBack(batches.flatMap(({ decisions }) => decisions), unsent),
    }
  }
  const { prepared: own, dropped, heldModels } = await prepare(kind, skipModels)
  const items = own.filter((item): item is PreparedItem<K> => auditKind(item) === kind)
  const { waiting, unsharedDiffs } = await waitingForOther(input, items, window.endsAt, async (other, models) => {
    const others = submission.manifest.modelOrder.map((model) => model.toLowerCase()).filter((model) => !models.has(model))
    try {
      const role = other === 'kbf' ? AUDITOR_ROLE.KBF : AUDITOR_ROLE.INTEGRITY
      if (!await input.suite.auditorRegistry.canActAt(input.address, window.epoch, role)) return []
      const { prepared } = await prepare(other, new Set([...skipModels, ...others]))
      return other === 'kbf' ? prepared : prepared.filter(({ audit }) => !billingToShare.has(normalized(audit.evidenceHash)))
    } catch (error) {
      console.warn(chalk.yellow(`The ${AUDITS_OF[other]} of epoch ${window.epoch} could not be prepared (${asError(error).message})`))
      return null
    }
  })
  return {
    items: items.filter((item) => !waiting.has(item)).map((item) => (unsharedDiffs.has(item) ? { ...item, unsharedDiffs: unsharedDiffs.get(item)! } : item)),
    undecided: dropped.filter(({ leavesOpen }) => leavesOpen),
    heldModels: [...heldModels, ...[...waiting.keys()].map(({ audit }) => audit.model)],
  }
}

/** `source` with the auditor channel's reports, as if they were on-chain already: what is confirmed, held back or already reported follows from both. */
function withChannel(input: SubmitV2Input, source: V2ReportSource, window: EpochWindow): V2ReportSource {
  return input.channel ? withChannelReports(source, input.channel.reports, window) : source
}

/** One contract's reports of an epoch, read when a submit first needs them. */
function reportReader(input: SubmitV2Input, source: V2ReportSource, window: EpochWindow): () => Promise<ModuleReports> {
  return async () => readModuleReports(source, {
    epoch: window.epoch, epochStartedAt: window.startedAt, now: await chainNow(input.suite.provider), auditor: input.address,
    auditedModels: configuredVerifierModels(input.config.verifier), timing: input.testTiming,
  })
}

/** Prepares what each contract takes of the epoch's runs: KBF V2, and the billing audits when configured. */
async function prepareEpoch(input: SubmitV2Input, of: {
  submission: V2SubmissionSource
  window: EpochWindow
  billingOnly: boolean
  /** Prepares the audits of this contract alone, and throws whatever goes wrong with them. */
  only?: ServiceAuditKind
  /** Models (lower case) that are left alone, on every contract. */
  skipModels: ReadonlySet<string>
  leaveUnsent: Batch['leaveUnsent']
  result: SubmitV2Result
}): Promise<{
  batches: Batch[]; kbfReports: ModuleReports | null; kbfError?: unknown; failed: ReadonlySet<ServiceAuditKind>
  /** Reads this auditor's confirmations again, for the deadline in the health snapshot. */
  refreshConfirmations: () => Promise<unknown>
}> {
  const { suite, evidenceDir, banksDir, address } = input
  const { submission, window, billingOnly, only, skipModels, leaveUnsent, result } = of
  const { runIds } = submission
  const isPrepared = (model: string) => !skipModels.has(model.toLowerCase())
  const manifest: VerifierRunManifestV1 = {
    ...submission.manifest,
    modelOrder: submission.manifest.modelOrder.filter(isPrepared),
    models: submission.manifest.models.filter(({ model }) => isPrepared(model)),
  }
  const { epoch } = window
  const secondsLeftInEpoch = window.endsAt - await chainNow(suite.provider)
  // Read once: an integrity contract the owner took out neither holds nor sends anything, and a failed read here stops billing
  // alone. The wiring check before it reads the same slot, and a failure there stops the whole submit until the next one.
  const integrityAttached = suite.integrity === null ? false : await suite.integrityAttached().catch((error: unknown) => asError(error))
  const chains = v2ConfiguredSources(suite, epoch, { dataDir: input.dataDir ?? null })
  const sources = chains.map((source) => withChannel(input, source, window))
  const kbfSource = sources[0]!
  // Read once per contract for the preparation; every send reads them again (`recheckKbfV2`, `recheckBilling`).
  const firstReports = new Map<V2ReportSource, Promise<ModuleReports>>()
  const reportsOnce = (source: V2ReportSource): Promise<ModuleReports> => {
    const reports = firstReports.get(source) ?? reportReader(input, source, window)()
    firstReports.set(source, reports)
    return reports
  }

  const epochState = await loadEpochState(evidenceDir, manifest.epoch, input.testTiming)
  // Close audit windows whose sellers are all finished (or that the end of the epoch closes).
  if (!input.dryRun) {
    for (const closed of await closeFinishedWindowsRecovering({
      evidenceDir, epoch: manifest.epoch, state: epochState, secondsLeftInEpoch, timing: input.testTiming, skipModels,
    })) console.log(chalk.green(`${closed.model}: audit window closed (${closed.closeReason})`))
  }
  // A model whose started confirmations wait to be audited again is held for them, on every contract: its evidence would
  // publish the questions they are asked again. Only for a report whose confirmer this auditor still is and that is not
  // settled. Unreadable, every waiting confirmation holds, but unreadable billing reports hold nothing: KBF V2 does not wait
  // for them. A contract that takes nothing from this auditor is not asked. Without a health snapshot nothing is read while none waits.
  const holdsFor = (stillMine: Parameters<typeof confirmationsHoldingSubmit>[0]['stillMine']) => confirmationsHoldingSubmit({
    state: epochState, secondsLeftInEpoch, stillMine, timing: input.testTiming,
  })
  /** The confirmations still this auditor's on every contract (`confirmationTurns`); their deadline goes into the health snapshot. */
  const readTurns = async (read: (source: V2ReportSource) => Promise<ModuleReports>): Promise<Set<string>> => {
    const scan = { checkedAt: Date.now(), chainNow: await chainNow(suite.provider) }
    const turns = new Set<string>()
    const scans: Array<ConfirmationScan | undefined> = []
    for (const source of sources) {
      const billing = source.label === 'billing'
      if (billing ? integrityAttached !== true : billingOnly) {
        if (billing && integrityAttached instanceof Error) scans.push(undefined)
        continue
      }
      try {
        const live = await dropSettledConfirmations((await read(source)).pending, source, epoch)
        for (const key of confirmationTurns(live)) turns.add(key)
        scans.push({ endsAt: firstConfirmationEnd(live, (model) => verifierModelServices(input.config.verifier, model), window.endsAt), ...scan })
      } catch (error) {
        if (!billing || billingOnly) throw error
        scans.push(undefined)
        if (confirmationHolds.size > 0) {
          console.warn(chalk.yellow(`Could not read which billing confirmations are still this auditor's: ${asError(error).message}; they hold no model this time`))
        }
      }
    }
    const confirmation = earliestConfirmation(scans)
    if (input.health && confirmation) input.health.report.confirmation = confirmation
    return turns
  }
  let confirmationHolds = holdsFor(null)
  if (confirmationHolds.size > 0 || input.health) {
    try {
      const turns = await readTurns(reportsOnce)
      confirmationHolds = holdsFor((cell) => turns.has(confirmationTurnKey(cell) ?? ''))
    } catch (error) {
      if (confirmationHolds.size > 0) console.warn(chalk.yellow(`Could not read which confirmations are still this auditor's: ${asError(error).message}; `
        + 'every confirmation waiting to be audited again holds its model this time'))
    }
  }
  // A dry run marks its file as incomplete first, so a failure below never leaves an older one looking current.
  if (input.dryRun && !await markDryRunPreparing(evidenceDir, manifest.epoch, runIds).catch(() => false)) {
    console.warn(chalk.yellow(`An older ${dryRunPreparedPath(evidenceDir, manifest.epoch)} could not be marked or removed; it is not this dry run's.`))
  }

  // A confirmer reads which check flagged from the published evidence, so without a publication only the DIFFs wait.
  const published = input.target !== null
  const chainId = (await suite.provider.getNetwork()).chainId
  const prepareBatch = async (source: V2ReportSource, chain: V2ReportSource): Promise<Batch> => {
    const billing = source.label === 'billing'
    const reports = await reportsOnce(source)
    const guardsOver = (over: ModuleReports, queryModelAudits = source.queryModelAudits): Promise<ModuleGuards> => moduleGuards({
      source, reports: over, auditor: address, epoch, evidenceDir,
      reader: createPublishedFlagReader({ ...source, queryModelAudits }, (cidPath) => fetchIpfsText(cidPath, { ipfsGateway: input.ipfsGateway })),
      diffHoldEpochs: input.config.verifier?.diffHoldEpochs ?? DIFF_HOLD_EPOCHS,
      timing: input.testTiming,
    })
    const guards = await guardsOver(reports, memoized(source.queryModelAudits))
    const freshGuards = async () => guardsOver(await reportReader(input, source, window)())
    const checks = billing ? await suite.integrity!.checkConfigs() : []
    const { audits: prepared, excluded, decisions, heldBack } = await prepareModelAudits({
      evidenceDir, banksDir, manifest, auditor: address,
      resolveAgentOwner: (agentId) => suite.agentOwner(agentId),
      config: input.config.verifier,
      auditWindow: (model) => readAuditWindow(evidenceDir, manifest.epoch, model).catch((error: unknown) => {
        if (!(error instanceof DamagedFileError)) throw error
        console.warn(chalk.yellow(`${error.message}.`))
        return { state: 'open', sellers: [] }
      }),
      confirmationHold: (model) => confirmationHoldReason(confirmationHolds.get(model.trim().toLowerCase())),
      // Which of a seller's rows is sent depends on the report waiting now, judged by what this contract takes of each.
      sameCheck: guards.sameCheck,
      projectCandidate: (readings) => {
        if (!billing) {
          const model = projectModel(readings)
          return { verdict: model.value, flaggedBy: model.flaggedBy, passedBy: model.passedBy }
        }
        const projection = projectBilling({ readings: readings.readings, billing: readings.billing, confirming: readings.confirming, checks })
        // No billing test ran for the result: there is nothing to judge it by, and it never takes a seller's row.
        return projection.verdict === null ? null : {
          verdict: projection.verdict, flaggedBy: projection.flaggedBy, passedBy: projection.passedBy,
          faultFlags: projection.fault, unjudgedFlags: projection.unjudged, provenAlone: projection.provenAlone,
        }
      },
      checkFlags: source.checkFlags,
      ...(billing ? { evidenceSuffix: BILLING_EVIDENCE_SUFFIX } : {}),
    })
    const note = billing ? (line: string) => `billing: ${line}` : (line: string) => line
    const noted = ({ model, detail }: UnsentItem): UnsentItem => ({ model, detail: note(detail) })
    leaveUnsent(heldBack.map(noted))
    const byReason = new Map<string, number>()
    for (const entry of excluded) {
      const key = `${entry.model}: ${entry.reason}`
      byReason.set(key, (byReason.get(key) ?? 0) + 1)
    }
    for (const [key, count] of byReason) console.log(chalk.dim(`Held back ${count} seller(s) — ${note(key)}`))

    const contract = getAddress(source.contractAddress)
    const ledgerPath = modelAuditLedgerPath(evidenceDir, manifest.runId, chainId, contract)
    const ledger = await readModelAuditLedger(ledgerPath, { runId: manifest.runId, epoch: manifest.epoch, auditor: address, chainId, contract })
    // An audit that waits in the auditor channel keeps its key like a submitted one.
    const waiting = (input.channel?.own.audits ?? []).filter(({ audit }) => audit.kind === (billing ? 'billing' : 'kbf'))
    const taken = { models: { ...ledger.models, ...Object.fromEntries(waiting.map(({ key, audit }) => (
      [key, { status: 'submitted' as const, evidenceHash: audit.evidenceHash }]
    ))) } }
    const items: PreparedItem[] = []
    const outcomes: ModelOutcome[] = []
    const refused: UnsentItem[] = []
    for (const audit of prepared) {
      const ready = billing
        ? await billingItems(input, audit, guards, freshGuards, published)
        : await kbfItems(input, audit, guards, freshGuards, published)
      for (const drop of ready.dropped) {
        console.log(chalk.dim(note(`${audit.model} agent ${drop.agentId}: left out: ${drop.reason}`)))
        if (drop.held) leaveUnsent([noted({ model: audit.model, detail: `${audit.model} ${drop.agentId}: ${drop.reason}` })])
        result.dropped.push({ ...drop, model: audit.model, audit: source.label })
      }
      if (ready.closed || ready.noRole) refused.push({ model: audit.model, detail: `${audit.key}: ${ready.reason}` })
      outcomes.push({
        model: audit.model, sent: ready.items.flatMap((item) => item.audit.results), dropped: ready.dropped,
        none: ready.items.length > 0 || ready.dropped.length > 0 ? null : ready.closed ? 'epoch-over' : 'no-role',
      })
      items.push(...ready.items.map((item) => ({
        ...item, audit: withLedgerKey(item.audit, taken, evidenceDir, manifest.runId, billing ? BILLING_EVIDENCE_SUFFIX : ''),
      })))
      if (ready.items.length === 0) console.log(chalk.dim(note(`${audit.key}: ${ready.reason}`)))
    }
    leaveUnsent(refused.map(noted))
    const recovered = input.dryRun || only ? 0 : await recoverUnqueued({
      source: chain, reports, items, auditor: address, epoch, epochStartedAt: window.startedAt, ledger, ledgerPath,
    })
    return {
      label: source.label, source: chain, reports, submission, epoch, epochStartedAt: window.startedAt, ledgerPath, ledger, items, prepared, leaveUnsent,
      refused, recovered, decisions,
      decided: decisionsAfterGuards(decisions, outcomes),
      closed: async () => {
        const now = await suite.registry.currentEpoch()
        return now === epoch ? null : `the chain is in epoch ${now} now`
      },
    }
  }

  const batches: Batch[] = []
  /** The contracts whose audits could not be prepared. */
  const failed = new Set<ServiceAuditKind>()
  let kbfError: unknown
  const everyModel = (reason: string) => manifest.modelOrder.map((model): UnsentItem => ({ model, detail: `${model}: ${reason}` }))
  const refreshConfirmations = () => readTurns((source) => reportReader(input, source, window)())
  for (const [index, source] of sources.entries()) {
    const chain = chains[index]!
    if (only && only !== auditKind(source)) continue
    if (source.label !== 'billing') {
      if (billingOnly) {
        console.log(chalk.dim(`KBF V2: ${address} has no KBF role in epoch ${epoch}; no KBF V2 audit is sent for it`))
        continue
      }
      try {
        batches.push(await prepareBatch(source, chain))
      } catch (error) {
        // The billing audits have a ledger and evidence of their own: they still go out, and the error is thrown after them.
        if (sources.length === 1 || input.dryRun || only) throw error
        kbfError = error
        failed.add('kbf')
        leaveUnsent(everyModel(`the KBF V2 audits of epoch ${epoch} could not be prepared (${asError(error).message}); the next submit tries again`))
      }
      continue
    }
    // Whatever goes wrong here leaves the KBF V2 audits as they are.
    try {
      if (!await suite.auditorRegistry.canActAt(address, epoch, AUDITOR_ROLE.INTEGRITY)) {
        console.log(chalk.dim(`billing: ${address} has no integrity role in epoch ${epoch}; no billing audit is sent for it`))
        continue
      }
      if (integrityAttached instanceof Error) throw integrityAttached
      if (!integrityAttached) {
        console.log(chalk.yellow('billing: the billing audits are in no verification registry slot now; no billing audit is sent'))
        continue
      }
      batches.push(await prepareBatch(source, chain))
    } catch (error) {
      if (only) throw error
      failed.add('billing')
      const reason = `the billing audits of epoch ${epoch} could not be prepared (${asError(error).message}); the next submit tries again`
      console.warn(chalk.yellow(reason))
      leaveUnsent(everyModel(reason))
      input.health?.report.errors.push({ stage: 'other', error })
      result.billing.push({ ...emptySendLoopTally(), failed: 1, unsent: everyModel(reason) })
    }
  }
  if (kbfError !== undefined) return { batches, kbfReports: await reportsOnce(kbfSource).catch(() => null), kbfError, failed, refreshConfirmations }
  // Without the KBF role nothing here rests on KBF V2's reports, so a failed read of them never costs the billing audits.
  return { batches, kbfReports: billingOnly || only ? null : await reportsOnce(kbfSource), failed, refreshConfirmations }
}

/** What one contract sends of one prepared audit. */
interface ReadyItems {
  items: PreparedItem[]
  dropped: readonly DroppedRow[]
  reason: string | null
  closed?: true
  noRole?: true
}

async function kbfItems(
  input: SubmitV2Input, original: PreparedModelAudit, guards: ModuleGuards, freshGuards: () => Promise<ModuleGuards>, allowDiff: boolean,
): Promise<ReadyItems> {
  const { suite, address: self } = input
  const { audit, results, dropped, reason, closed, noRole } = await prepareKbfV2({ suite, self, audit: original, allowDiff, ...guards })
  return {
    dropped, reason, ...(closed ? { closed } : {}), ...(noRole ? { noRole } : {}),
    items: !audit ? [] : [{
      label: 'KBF V2', audit, results,
      rows: results.map((row) => `${row.agentId}=${row.verdict}/${row.checks}`).join(' '),
      recheck: (sending) => recheckKbfV2(suite, self, sending, { original, results, allowDiff, guards: freshGuards }),
      send: (sending, evidenceUri) => sendKbfV2({ suite, signer: input.signer!, audit: sending, results, evidenceUri }),
    }],
  }
}

async function billingItems(
  input: SubmitV2Input, original: PreparedModelAudit, guards: ModuleGuards, freshGuards: () => Promise<ModuleGuards>, allowFault: boolean,
): Promise<ReadyItems> {
  const { suite, address: self } = input
  const { audit, results, provenAlone, dropped, reason, closed } = await prepareBilling({ suite, self, audit: original, allowFault, ...guards })
  return {
    dropped, reason, ...(closed ? { closed } : {}),
    items: !audit ? [] : [{
      label: 'billing', audit, results, provenAlone,
      rows: results.map((row) => `${row.agentId}=${row.verdict}/${row.faultFlags}`).join(' '),
      recheck: (sending) => recheckBilling(suite, self, sending, { original, results, allowFault, guards: freshGuards }),
      send: (sending, evidenceUri) => sendBilling({ suite, signer: input.signer!, audit: sending, results, evidenceUri }),
    }],
  }
}

/**
 * Records unfinished ledger entries that already mined on-chain even when every row of their audit was filtered out as
 * already on chain (the send loop then never looks for them). Returns how many.
 */
async function recoverUnqueued(input: Parameters<typeof ownSubmissions>[0] & { ledger: ModelAuditLedgerV1; ledgerPath: string }): Promise<number> {
  const { ledger, ledgerPath, items } = input
  const queued = new Set(items.map(({ audit }) => audit.key))
  const unfinished = Object.entries(ledger.models)
    .filter(([key, entry]) => !queued.has(key) && entry.status !== 'submitted' && Boolean(entry.evidenceHash))
  if (unfinished.length === 0) return 0
  const findAttempt = ownSubmissions({ ...input, items: [] })
  let recovered = 0
  for (const [key, entry] of unfinished) {
    const sent = await findAttempt({ modelHash: entry.modelHash, evidenceHash: entry.evidenceHash })
    if (!sent) continue
    ledger.models[key] = { ...entry, status: 'submitted', error: null, transactionHash: sent.transactionHash, blockNumber: sent.blockNumber }
    recovered += 1
    console.log(chalk.dim(`${key}: recovered earlier on-chain submission (${sent.transactionHash})`))
  }
  if (recovered > 0) await writeModelAuditLedger(ledgerPath, ledger)
  return recovered
}

/** Sends one contract's audits of an epoch. `uploads` holds this submit's publications by evidence hash. */
function sendBatch(input: SubmitV2Input & { health: SendHealth }, batch: Batch, uploads: Map<string, Promise<AuditPublicationV1>>): Promise<SendLoopTally> {
  const { items, ledger, label } = batch
  const itemOf = new Map(items.map((item) => [item.audit.key, item]))
  return sendModelAudits(
    items.map(({ audit }) => ({ audit, previous: ledger.models[audit.key] ?? null })), ledger, {
      findSubmission: ownSubmissions({
        source: batch.source, reports: batch.reports, items, auditor: input.address, epoch: batch.epoch, epochStartedAt: batch.epochStartedAt,
      }),
      writeEvidence: (audit) => writeModelAuditEvidence(audit),
      publish: input.target ? publishWhileOpen({ ...input, target: input.target, batch, uploads }) : null,
      writeLedger: (value) => writeModelAuditLedger(batch.ledgerPath, value),
      warn: (line) => console.warn(chalk.yellow(line)),
      log: (kind, line) => console.log(kind === 'recovered' ? chalk.dim(`${label}: ${line}`) : chalk.green(`${label}: ${line}`)),
      submitAgain: input.runId ? `antseed verifier submit --run-id ${input.runId}` : 'antseed verifier submit',
      recheckBeforeSend: (audit) => itemOf.get(audit.key)!.recheck(audit),
      submit: (audit, evidenceUri) => sendWithBalance(input.health, input.suite, input.address, () => itemOf.get(audit.key)!.send(audit, evidenceUri)),
    },
  )
}

/** What each transaction would send: its results per verdict, then each seller agent with its verdict and check bits. */
function printPrepared(batches: readonly Batch[]): void {
  for (const { label, items } of batches) {
    for (const { audit, rows } of items) {
      const counts = Object.entries(VERDICT_NAMES).flatMap(([verdict, name]) => {
        const count = audit.results.filter((row) => row.verdict === Number(verdict)).length
        return count > 0 ? [`${count} ${verdictLabel(auditKind({ label }), name)}`] : []
      })
      console.log(`${audit.key}: ${label}: ${audit.results.length} result(s), ${counts.join(', ')}: ${rows}`)
    }
  }
}

/**
 * Right after an exchange rebuilt damaged channel files, a channel that looks out of order says nothing: this auditor no
 * longer knows when another one last had its post. So nothing goes out alone until one is in touch or that hour is over.
 */
export function assertChannelRebuilt(channel: ChannelView | null | undefined, now: number): void {
  const { rebuiltAt } = channel?.own ?? {}
  if (!channel || channel.usable || rebuiltAt === undefined || now - rebuiltAt >= ONLINE_SECONDS) return
  throw new Error('the auditor channel\'s files were damaged and rebuilt, and no other auditor was in touch since: nothing is sent '
    + `for another ${Math.ceil((rebuiltAt + ONLINE_SECONDS - now) / 60)} minute(s), or until \`antseed verifier exchange\` reaches one`)
}

/**
 * The models (lower case) whose signed audits wait in the auditor channel: nothing newer of them goes out before those. While
 * the channel does not work, only `submit` can send them: at once what no other auditor got, the rest once it is overdue.
 */
export function heldModels(channel: ChannelView | null | undefined, now: number, epochEndsAt: number): Set<string> {
  const waits = ({ audit }: HeldAudit) => {
    const finishedAt = channel!.reports.sharedAt[audit.evidenceHash]
    return channel!.usable || (finishedAt !== undefined && now < overdueAt({ finishedAt }, epochEndsAt))
  }
  return new Set(channel?.own.audits.filter((held) => held.audit.kind !== 'tee' && waits(held)).map(({ model }) => model.toLowerCase()))
}

/**
 * `items` without the models that go through the auditor channel, and those: a model that needs it (`needsChannel`), or
 * with a signed audit of any auditor that waits there, since the evidence of an answer shows what it answers. A model is
 * never split, between the contracts neither.
 */
export async function splitForChannel<T extends Pick<PreparedItem, 'audit' | 'provenAlone'>>(
  items: readonly T[], channel: ChannelView | null | undefined, epochEndsAt: number, suite: Pick<VerificationV2Suite, 'provider'>,
): Promise<{ items: T[]; shared: T[] }> {
  if (!channel?.usable) return { items: [...items], shared: [] }
  const now = await chainNow(suite.provider)
  const models = new Set([
    ...items.filter((item) => needsChannel(rowsToAnswer(item), now, epochEndsAt)).map(({ audit }) => normalized(audit.modelHash)),
    ...channel.own.audits.flatMap(({ audit }) => (audit.kind === 'tee' ? [] : [audit.modelHash])),
    ...channel.reports.audits.filter((audit) => !hasLapsed(audit, now, epochEndsAt)).map(({ modelHash }) => modelHash),
  ])
  const isShared = ({ audit }: T) => models.has(normalized(audit.modelHash))
  return { items: items.filter((item) => !isShared(item)), shared: items.filter(isShared) }
}

/** The rows of an audit that another auditor may have to answer: all but the FAULTs that one auditor confirms. */
function rowsToAnswer({ audit, provenAlone }: Pick<PreparedItem, 'audit' | 'provenAlone'>): PreparedModelAudit['evidence']['results'] {
  return audit.evidence.results.filter((row) => !provenAlone?.has(resultTimeKey(BigInt(row.agentId), row.serviceHash)))
}

/** Why nothing may be sent now, or null: an earlier transaction of `sender` is pending, or that cannot be read. */
export async function pendingTransactionReason(suite: VerificationV2Suite, sender: string, settleMs?: number, report?: SubmitReport): Promise<string | null> {
  const pending = await pendingTransactionCount(suite, sender, settleMs)
  if (pending === 0) return null
  if (pending === null) report?.errors.push({ stage: 'other', error: new ChainUnreadableError('could not read whether the auditor wallet has a pending transaction') })
  else if (report) report.pendingTxCount = pending
  console.warn(chalk.yellow(pending === null
    ? `Could not read whether ${sender} has a transaction still pending, so nothing is sent this time, `
      + 'to be sure no audit goes out twice. The next `antseed verifier submit` or watch tick tries again.'
    : `${pending} transaction(s) from ${sender} are still pending, perhaps an earlier submit's. `
      + 'Nothing is sent until they are mined or dropped, so no audit goes out twice; the next `antseed verifier submit` or watch tick checks again. '
      + 'If one stays stuck, replace it: send 0 ETH to your own address on the same nonce (`cast nonce --block latest <address>`) with a higher fee, '
      + 'or wait until the RPC drops it. Results not sent by the end of the epoch are lost.'))
  return pending === null ? 'not sent: could not check pending transactions' : 'not sent while earlier transaction(s) are pending'
}

/**
 * The publisher that asks the chain right before anything is public whether the contract still takes the epoch's audits.
 * Evidence both contracts name is uploaded once (`uploads`).
 */
function publishWhileOpen(input: Pick<SubmitV2Input, 'evidenceDir' | 'banksDir'> & {
  target: PublicationTarget; batch: Batch; uploads: Map<string, Promise<AuditPublicationV1>>
}): (audit: PreparedModelAudit) => Promise<AuditPublicationV1> {
  const { batch, uploads } = input
  return async (audit) => {
    const assertOpen = async () => {
      let closed: string | null
      try {
        closed = await batch.closed()
      } catch (error) {
        throw new Error(`could not read the epoch on the chain right before the upload (${asError(error).message}), so nothing of ${audit.model} is published`)
      }
      if (closed) throw new Error(`${closed}, so nothing of ${audit.model} from epoch ${batch.epoch} is published: its audit could no longer be recorded`)
    }
    const key = normalized(audit.evidenceHash)
    const earlier = uploads.get(key)
    if (earlier) {
      await assertOpen()
      return earlier
    }
    const upload = publish(input.evidenceDir, input.banksDir, batch.submission.manifest, audit, input.target, assertOpen)
    uploads.set(key, upload)
    upload.catch(() => uploads.delete(key))
    return upload
  }
}

/**
 * Finds this auditor's own submission of an audit's evidence, its events of the epoch read once. A row can go out again on
 * the evidence of an audit already sent (after a revocation, or a row held then): the transactions the preparation already
 * counted are not the one this evidence is about to be sent in.
 */
function ownSubmissions(input: {
  source: V2ReportSource; reports: ModuleReports; items: ReadonlyArray<{ audit: PreparedModelAudit }>; auditor: string; epoch: bigint; epochStartedAt: number
}): (audit: { modelHash: string; evidenceHash: string }) => Promise<{ transactionHash: string; blockNumber: number; evidenceUri: string } | null> {
  const { source, auditor, epoch } = input
  const sending = new Set(input.items.map(({ audit }) => normalized(audit.evidenceHash)))
  const countedIn = new Set(input.reports.events
    .filter((event) => getAddress(event.auditor) === getAddress(auditor)).map((event) => normalized(event.transactionHash)))
  const read = async () => source.queryModelAudits({ auditor }, await source.firstBlockAtOrAfter(input.epochStartedAt, source.deploymentBlock))
  let events: ReturnType<typeof read> | null = null
  return async (audit) => {
    events ??= read()
    try {
      return (await events).find((event) => normalized(event.modelHash) === normalized(audit.modelHash)
        && normalized(event.evidenceHash) === normalized(audit.evidenceHash) && event.epoch === epoch
        && !(sending.has(normalized(audit.evidenceHash)) && countedIn.has(normalized(event.transactionHash)))) ?? null
    } catch (error) {
      events = null
      throw new Error(`could not check whether this audit is already on-chain, so it is not sent (${asError(error).message})`, { cause: error })
    }
  }
}

/** A tally's verdict as the contract names it: the billing audits have CLEAN and FAULT for SAME and DIFF. */
const INTEGRITY_VERDICT_NAMES: Readonly<Record<string, string>> = { SAME: 'CLEAN', DIFF: 'FAULT' }

/** A verdict as the contract that takes `kind` names it. */
export function verdictLabel(kind: ServiceAuditKind, verdict: string): string {
  return kind === 'billing' ? INTEGRITY_VERDICT_NAMES[verdict] ?? verdict : verdict
}

/**
 * Which of this auditor's results of the epoch have the reports their verdict needs on the contract (one SAME, two DIFFs
 * by default), and which still wait for another auditor. A read that fails only warns: everything is sent already.
 */
async function printConfirmations(input: SubmitV2Input, batch: Batch): Promise<void> {
  const { prepared, source, label } = batch
  if (prepared.length === 0) return
  try {
    const window = { epoch: batch.epoch, startedAt: batch.epochStartedAt, endsAt: 0 }
    const [{ reports }, voter] = await Promise.all([reportReader(input, source, window)(), source.payoutOf(input.address)])
    console.log(chalk.bold(`${label} confirmations (distinct auditor payout addresses reporting each result of epoch ${batch.epoch})`))
    for (const [hash, model] of new Map(prepared.map((audit) => [normalized(audit.modelHash), audit.model]))) {
      const results = ownResultTallies({ reports, auditor: voter, modelHash: hash })
      const waiting = results.filter(({ tally }) => tally.reports < tally.required)
      console.log(`  ${model}: ${results.length - waiting.length} recorded, ${waiting.length} waiting for another auditor`)
      for (const { agentId, tally } of waiting) {
        const verdict = verdictLabel(auditKind(batch), tally.verdict)
        console.log(chalk.dim(`    agent ${agentId}: ${verdict} ${tally.reports}/${tally.required}`))
      }
    }
  } catch (error) {
    console.warn(chalk.yellow(`Could not read ${label} confirmations: ${asError(error).message}`))
  }
}

/** A log query answered once per arguments for the preparation (one submit reads one epoch's logs many times). */
function memoized(query: V2ReportSource['queryModelAudits']): V2ReportSource['queryModelAudits'] {
  const answers = new Map<string, ReturnType<typeof query>>()
  return (filter, from, to) => {
    const key = `${normalized(filter.model ?? '')}:${normalized(filter.auditor ?? '')}:${from}:${to}`
    let answer = answers.get(key)
    if (!answer) {
      answer = query(filter, from, to)
      answers.set(key, answer)
      answer.catch(() => answers.delete(key))
    }
    return answer
  }
}
