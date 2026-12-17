import { join } from 'node:path'
import chalk from 'chalk'
import { getAddress, type AbstractSigner } from 'ethers'
import { fetchIpfsText } from '@antseed/model-verifier'
import type { VerificationV2Suite } from '@antseed/node/payments'
import type { AntseedConfig } from '../../../config/types.js'
import { readAuditWindow } from '../../../verifier/audit-window.js'
import { readVerifierRunManifest, type VerifierRunManifestV1 } from '../../../verifier/audit-artifacts.js'
import { loadEpochState } from '../../../verifier/epoch-plan.js'
import { closeFinishedWindowsRecovering } from '../../../verifier/first-look-recovery.js'
import {
  modelAuditLedgerPath, prepareModelAudits, readModelAuditLedger, resultTimeKey, writeModelAuditEvidence, writeModelAuditLedger,
  type AuditPublicationV1, type PreparedModelAudit, type PreparedRowDecisionV1,
} from '../../../verifier/model-audit.js'
import { confirmationHoldReason, confirmationTurnKey, confirmationsHoldingSubmit } from '../../../verifier/confirmation-hold.js'
import { chainNow } from '../../../verifier/chain-clock.js'
import { DIFF_HOLD_EPOCHS } from '../../../verifier/diff-hold.js'
import { writeEpochOverview } from '../../../verifier/epoch-overview.js'
import { dryRunPreparedPath, markDryRunPreparing, recordSubmitOutcome, writeDryRunPrepared } from '../../../verifier/epoch-submission-record.js'
import { configuredVerifierModels } from '../../../verifier/model-config.js'
import { readModuleReports, type ModuleReports } from '../../../verifier/module-reports.js'
import { disputedSellers, dropSettledConfirmations } from '../../../verifier/pending-confirmations.js'
import { createPublishedFlagReader } from '../../../verifier/same-check.js'
import type { TestTimingConfig } from '../../../verifier/test-timing.js'
import { auditedModels, findAuditedModelKey } from '../../../verifier/audited-models.js'
import { microUsd, readCapturedOffers, type ExcessivePriceRecordV1 } from '../../../verifier/methods/excessive-price/excessive-price.js'
import { judgeCapturedOffers, previousEpochVolume, sellerUsageShare, writeExcessivePriceFile } from '../../../verifier/methods/excessive-price/judge-epoch.js'
import { prepareKbfV2, recheckKbfV2, sendKbfV2 } from '../../../verifier/publish/kbf-v2.js'
import { attachExcessivePrice, excessivePriceOnlyAudit, prepareBilling, recheckBilling, sendBilling, splitBillingAudit } from '../../../verifier/publish/billing.js'
import { confirmationTurns, moduleGuards } from '../../../verifier/publish/module-guards.js'
import type { DroppedRow, ModuleGuards } from '../../../verifier/publish/v2-common.js'
import { v2ReportSources, type V2ReportSource } from '../../../verifier/run-chain.js'
import { isLocalUrl } from '../../../verifier/test-publication.js'
import { asError, normalized } from '../../../verifier/utils.js'
import { requireCryptoConfig } from '../../payment-utils.js'
import { epochSubmissionManifest, pendingTransactionCount, publish, sendModelAudits, warnUnsentPreviousEpoch, type PublicationTarget, type SendLoopTally } from './submit.js'

/**
 * `verifier submit` against the V2 contracts (M005). Each model audit goes out twice: its
 * model verdicts to the KBF V2 audits (this epoch only, sent first: KBF has no grace window) and its billing flags to
 * the billing audits (this epoch, or the last one during its grace window). Both name one evidence document, except
 * when the excessive-price check judged sellers of the model: the billing audit's evidence is then that document with
 * the price records added (`attachExcessivePrice`), so the check's chain reads never hold up the KBF V2 send. Each
 * audit has its own ledger, so one never hides the other.
 *
 * With `runId`, only that run is submitted (`v2SubmissionSources`). With `confirm`, every transaction is prepared
 * first and `confirm` is asked once with their number before any is sent; without it each audit is sent as soon as it
 * is prepared.
 *
 * Each contract's rows go through its own guards (`moduleGuards`) when they are prepared, and again on reports read right
 * before each send. What the current epoch's submit leaves unsent is recorded, so the next epoch's first submit says it.
 */
export interface SubmitV2Input {
  config: AntseedConfig
  suite: VerificationV2Suite
  evidenceDir: string
  banksDir: string
  address: string
  signer: AbstractSigner | null
  rpcUrl?: string
  testTiming: TestTimingConfig | null
  /** IPFS publication; null when off (a DIFF or FAULT is then held). */
  target: PublicationTarget | null
  testGatewayUrl?: string
  dryRun: boolean
  runId?: string
  /** Asked once with the number of transactions before any is sent; it throws to cancel. */
  confirm?: (count: number) => Promise<void>
  /** Delay between the two pending-nonce reads (`pendingTransactionCount`); tests override to 0. */
  pendingTxSettleMs?: number
}

/** One epoch's submission: its manifest and the runs it holds. */
export interface V2SubmissionSource {
  epoch: bigint
  /** KBF V2 takes only the current epoch: it has no grace window. */
  kbf: boolean
  manifest: VerifierRunManifestV1
  runIds: string[]
  /** Results the epoch still holds for a later submit (a confirmation waiting for its re-check). */
  held: string[]
}

/**
 * What one V2 submit sends, in order: the last epoch's runs merged while its billing grace window is open (billing only;
 * first, since that window is the next to close), then the current epoch's (KBF and billing). With `runId`, that run
 * alone, and only when it is a completed run of one of those epochs on the on-chain clock: a missing or other run is an
 * error, and no other run is read.
 */
export async function v2SubmissionSources(input: {
  evidenceDir: string
  epoch: bigint
  previousWindowOpen: boolean
  testTiming: TestTimingConfig | null
  runId?: string
}): Promise<V2SubmissionSource[]> {
  const { epoch } = input
  if (input.runId) {
    const manifest = await readVerifierRunManifest(input.evidenceDir, input.runId)
    if (manifest.state === 'running') throw new Error(`run ${manifest.runId} has not completed yet`)
    if (manifest.epochSource !== 'onchain') {
      throw new Error(`run ${manifest.runId} used the ${manifest.epochSource} epoch fallback; only runs on an on-chain epoch can be submitted`)
    }
    const runEpoch = /^\d+$/.test(manifest.epoch) ? BigInt(manifest.epoch) : null
    if (runEpoch === epoch) return [{ epoch, kbf: true, manifest, runIds: [manifest.runId], held: [] }]
    if (runEpoch !== null && epoch > 0n && runEpoch === epoch - 1n && input.previousWindowOpen) {
      return [{ epoch: runEpoch, kbf: false, manifest, runIds: [manifest.runId], held: [] }]
    }
    throw new Error(`run ${manifest.runId} belongs to epoch ${manifest.epoch}; the current on-chain epoch is ${epoch}`
      + (input.previousWindowOpen ? `, and only epoch ${epoch - 1n}'s billing grace window is still open` : ''))
  }
  const sources: V2SubmissionSource[] = []
  const epochs: Array<{ epoch: bigint; kbf: boolean }> = []
  if (epoch > 0n && input.previousWindowOpen) epochs.push({ epoch: epoch - 1n, kbf: false })
  epochs.push({ epoch, kbf: true })
  for (const entry of epochs) {
    const merged = await epochSubmissionManifest(input.evidenceDir, entry.epoch, input.testTiming)
    if (merged) sources.push({ ...entry, manifest: merged.manifest, runIds: merged.runIds, held: merged.held })
  }
  return sources
}

export interface SubmitV2Result {
  kbf: SendLoopTally | null
  billing: SendLoopTally[]
  dropped: Array<DroppedRow & { audit: 'kbf' | 'billing'; model: string }>
  excessivePrice: number
}

function deferredTally(keys: readonly string[], reason: string): SendLoopTally {
  return {
    submitted: 0,
    recovered: 0,
    rerun: 0,
    failed: keys.length,
    notMined: 0,
    deferred: keys.length,
    held: 0,
    heldForRun: 0,
    unsent: keys.map((key) => `${key}: ${reason}`),
  }
}

/** A run that waited less than the rules is never submitted off a local fork, whatever the config says now. */
function refuseShortenedRuns(manifests: readonly VerifierRunManifestV1[], input: Pick<SubmitV2Input, 'config' | 'rpcUrl' | 'testTiming'>): void {
  const shortened = input.testTiming ? undefined : manifests.find((manifest) => manifest.testTiming)
  if (!shortened) return
  const { rpcUrl } = requireCryptoConfig(input.config, input.rpcUrl ? { rpcUrl: input.rpcUrl } : {})
  if (isLocalUrl(rpcUrl)) return
  throw new Error(`run ${shortened.runId} waited less than the audit rules (verifier.testTiming), so it is submitted only to a local fork: `
    + `the chain RPC must be on this machine (127.0.0.1 or localhost), not ${new URL(rpcUrl).host}`)
}

interface PendingBatch {
  label: 'KBF V2' | 'billing'
  keys: string[]
  send: () => Promise<SendLoopTally>
  record: (tally: SendLoopTally) => void
}

/** One module's outcome for a model audit, as a dry run's record reads it. */
interface ModuleOutcome {
  model: string
  sent: ReadonlyArray<{ agentId: bigint; serviceHash: string }>
  dropped: readonly DroppedRow[]
  /** Why the module takes nothing at all, when it dropped no row for it. */
  none: string | null
}

/**
 * What a dry run prepared, after the guards of both contracts: a row the preparation would send is sent when either
 * contract takes it, else it has the reason of the contract that keeps it closest to a send (held first).
 */
export function decisionsAfterGuards(
  decisions: readonly PreparedRowDecisionV1[], outcomes: readonly ModuleOutcome[],
): { decisions: PreparedRowDecisionV1[]; alreadyOnChain: Array<{ model: string; count: number }> } {
  const decisionOf = (drop: DroppedRow): PreparedRowDecisionV1['decision'] => (
    drop.code === 'superseded' || drop.code === 'already-on-chain' ? drop.code : drop.held ? 'held' : 'excluded'
  )
  const order: Array<PreparedRowDecisionV1['decision']> = ['held', 'superseded', 'already-on-chain', 'excluded']
  const decided = decisions.map((row): PreparedRowDecisionV1 => {
    if (row.decision !== 'send' || row.agentId === null || row.serviceHash === null) return row
    const key = resultTimeKey(BigInt(row.agentId), row.serviceHash)
    const of = outcomes.filter((outcome) => normalized(outcome.model) === normalized(row.model))
    const isRow = (entry: { agentId: bigint; serviceHash: string }) => resultTimeKey(entry.agentId, entry.serviceHash) === key
    if (of.some((outcome) => outcome.sent.some(isRow))) return row
    const drops = of.flatMap((outcome) => outcome.dropped.filter(isRow))
      .sort((left, right) => order.indexOf(decisionOf(left)) - order.indexOf(decisionOf(right)))
    if (drops[0]) return { ...row, decision: decisionOf(drops[0]), reasonCode: drops[0].code }
    const none = of.find((outcome) => outcome.none !== null)
    return none ? { ...row, decision: 'excluded', reasonCode: none.none } : row
  })
  const counts = new Map<string, number>()
  for (const row of decided) if (row.decision === 'already-on-chain') counts.set(row.model, (counts.get(row.model) ?? 0) + 1)
  return { decisions: decided, alreadyOnChain: [...counts].map(([model, count]) => ({ model, count })) }
}

export async function submitV2(input: SubmitV2Input): Promise<SubmitV2Result> {
  const { suite, evidenceDir, banksDir, address } = input
  const result: SubmitV2Result = { kbf: null, billing: [], dropped: [], excessivePrice: 0 }
  await suite.assertWiring()
  const epoch = await suite.registry.currentEpoch()
  const chainId = (await suite.provider.getNetwork()).chainId
  const deployBlock = suite.kbf.deploymentBlock ?? 0
  const billingDeployBlock = suite.billing.deploymentBlock ?? deployBlock
  const firstBlock = Number(await suite.boundaries.firstBlockAtOrAfter(await suite.registry.epochStartTime(epoch), deployBlock) ?? deployBlock)
  const auditedModelNames = configuredVerifierModels(input.config.verifier)
  const fetchText = (cidPath: string) => fetchIpfsText(cidPath, input.testGatewayUrl ? { ipfsGateway: input.testGatewayUrl } : {})

  // The epochs to submit: the last one for billing while its grace window is open, then this one (KBF and billing).
  const previousWindowOpen = epoch > 0n && await suite.registry.isAuditWindowOpen(epoch - 1n)
  if (!input.runId) await warnUnsentPreviousEpoch(evidenceDir, epoch, previousWindowOpen)
  const sources = await v2SubmissionSources({
    evidenceDir, epoch, testTiming: input.testTiming, previousWindowOpen,
    ...(input.runId ? { runId: input.runId } : {}),
  })
  if (sources.length === 0) {
    console.log(chalk.dim('Nothing to submit: no verifier run completed this epoch yet.'))
    return result
  }
  refuseShortenedRuns(sources.map((source) => source.manifest), input)

  // Pending-transaction guard: check the signer's pending nonce once before the first V2 send,
  // and stop every remaining V2 batch (including billing) whenever any send loop leaves an unmined transaction.
  let pendingChecked = false
  let haltedReason: string | null = null
  const ensureReadyToSend = async (): Promise<boolean> => {
    if (haltedReason) return false
    if (pendingChecked) return true
    pendingChecked = true
    const sender = input.signer ? await input.signer.getAddress() : address
    const stillPending = await pendingTransactionCount(suite, sender, input.pendingTxSettleMs)
    if (stillPending !== 0) {
      console.warn(chalk.yellow(stillPending === null
        ? `Could not read whether ${sender} has a transaction still pending, so nothing is sent this time, `
          + 'to be sure no audit goes out twice. The next `antseed verifier submit` or watch tick tries again.'
        : `${stillPending} transaction(s) from ${sender} are still pending, perhaps an earlier submit's. `
          + 'Nothing is sent until they are mined or dropped, so no audit goes out twice; the next `antseed verifier submit` or watch tick checks again. '
          + 'If one stays stuck, replace it: send 0 ETH to your own address on the same nonce (`cast nonce --block latest <address>`) with a higher fee, '
          + 'or wait until the RPC drops it. Results not sent by the end of the epoch are lost.'))
      haltedReason = stillPending === null
        ? 'not sent: could not check pending transactions'
        : 'not sent while earlier transaction(s) are pending'
      return false
    }
    return true
  }
  const runBatch = async (batch: PendingBatch): Promise<void> => {
    if (!await ensureReadyToSend()) {
      batch.record(deferredTally(batch.keys, haltedReason!))
      return
    }
    const tally = await batch.send()
    batch.record(tally)
    if (tally.notMined > 0) {
      haltedReason = 'not sent after an unmined transaction'
      console.warn(chalk.yellow(
        `Stopping remaining V2 submissions after an unmined ${batch.label} transaction; the next submit or watch tick sends them.`,
      ))
    }
  }
  // With a confirmation, every send waits until all are prepared and the count is confirmed.
  const pending: PendingBatch[] = []
  const dispatch = async (batch: PendingBatch) => {
    if (input.confirm) pending.push(batch)
    else await runBatch(batch)
  }

  // One upload per evidence document, whichever audit asks first.
  const published = new Map<string, Promise<AuditPublicationV1>>()
  // What the current epoch's submit leaves unsent (`recordSubmitOutcome`). The last epoch's is not recorded: its model
  // results can't be sent any more, and its record already said so when the epoch ended.
  const unsent: string[] = []
  let disputed: ReadonlySet<string> = new Set()
  for (const { epoch: audited, kbf, manifest, runIds, held } of sources) {
    if (haltedReason) {
      // The last epoch's sends stopped the submit before this epoch's turn: none of its results went out.
      if (kbf) unsent.push(...held, `KBF V2 and billing: ${haltedReason}`)
      continue
    }
    const dropped: SubmitV2Result['dropped'] = []
    const outcomes: ModuleOutcome[] = []
    const leaveUnsent = (lines: readonly string[]) => { if (kbf) unsent.push(...lines) }
    leaveUnsent(held)
    const flushDropped = () => {
      for (const drop of dropped) console.log(chalk.dim(`${drop.model} agent ${drop.agentId} (${drop.audit}): left out: ${drop.reason}`))
      leaveUnsent(dropped.filter((drop) => drop.held).map((drop) => `${drop.model} ${drop.agentId} (${drop.audit}): ${drop.reason}`))
      result.dropped.push(...dropped)
    }
    const noteModule = (
      audit: PreparedModelAudit, module: 'kbf' | 'billing',
      prepared: { results: ModuleOutcome['sent']; dropped: readonly DroppedRow[]; audit: unknown; reason: string | null; closed?: true },
    ) => {
      dropped.push(...prepared.dropped.map((row) => ({ ...row, audit: module, model: audit.model })))
      if (prepared.closed) leaveUnsent([`${audit.key} (${module}): ${prepared.reason}`])
      outcomes.push({
        model: audit.model, sent: prepared.results, dropped: prepared.dropped,
        none: prepared.audit || prepared.dropped.length > 0 ? null : prepared.closed ? 'window-closed' : 'no-role',
      })
    }
    const epochStartedAt = Number(await suite.registry.epochStartTime(audited))
    const [kbfSource, billingSource] = v2ReportSources(suite, audited) as [V2ReportSource, V2ReportSource]
    const readReports = async (source: V2ReportSource): Promise<ModuleReports> => readModuleReports(source, {
      epoch: audited, epochStartedAt, now: await chainNow(suite.provider), auditor: address, auditedModels: auditedModelNames, timing: input.testTiming,
    })
    // Read once per contract for the preparation; every send reads them again (`recheckKbfV2`, `recheckBilling`).
    const firstReports = new Map<V2ReportSource, ModuleReports>()
    const reportsOf = async (source: V2ReportSource): Promise<ModuleReports> => {
      const reports = firstReports.get(source) ?? await readReports(source)
      firstReports.set(source, reports)
      return reports
    }
    const guardsOver = (source: V2ReportSource, reports: ModuleReports, queryModelAudits = source.queryModelAudits): Promise<ModuleGuards> => moduleGuards({
      source, reports, auditor: address, epoch: audited, evidenceDir,
      reader: createPublishedFlagReader({ provider: source.provider, reportRound: source.reportRound, queryModelAudits }, fetchText),
      diffHoldEpochs: input.config.verifier?.diffHoldEpochs ?? DIFF_HOLD_EPOCHS,
      timing: input.testTiming,
    })
    const freshGuards = (source: V2ReportSource) => async () => guardsOver(source, await readReports(source))
    const auditedFirstBlock = audited === epoch && billingDeployBlock === deployBlock
      ? firstBlock
      : Number(await suite.boundaries.firstBlockAtOrAfter(await suite.registry.epochStartTime(audited), billingDeployBlock) ?? billingDeployBlock)

    const epochState = await loadEpochState(evidenceDir, manifest.epoch, input.testTiming)
    const secondsLeftInEpoch = Number(await suite.registry.epochStartTime(audited + 1n)) - await chainNow(suite.provider)
    // Close audit windows whose sellers are all finished (or that the end of the epoch closes).
    if (!input.dryRun) {
      for (const closed of await closeFinishedWindowsRecovering({
        evidenceDir, epoch: manifest.epoch, state: epochState, secondsLeftInEpoch, timing: input.testTiming,
      })) console.log(chalk.green(`${closed.model}: audit window closed (${closed.closeReason})`))
    }
    // A model whose started confirmations wait to be audited again is held for them, in either contract: its evidence
    // would publish the questions they are asked again. Only for a report whose confirmer this auditor still is and that
    // is not settled. Unreadable, every waiting confirmation holds. Nothing is read while none waits.
    const holdsFor = (stillMine: Parameters<typeof confirmationsHoldingSubmit>[0]['stillMine']) => confirmationsHoldingSubmit({
      state: epochState, secondsLeftInEpoch, stillMine, timing: input.testTiming,
    })
    let confirmationHolds = holdsFor(null)
    if (confirmationHolds.size > 0) {
      try {
        const turns = new Set<string>()
        for (const source of [kbfSource, billingSource]) {
          const { pending: waiting } = await reportsOf(source)
          for (const key of confirmationTurns(await dropSettledConfirmations(waiting, source, audited))) turns.add(key)
        }
        confirmationHolds = holdsFor((cell) => turns.has(confirmationTurnKey(cell) ?? ''))
      } catch (error) {
        console.warn(chalk.yellow(`Could not read which confirmations are still this auditor's: ${asError(error).message}; `
          + 'every confirmation waiting to be audited again holds its model this time'))
      }
    }
    // A dry run marks its file as incomplete first, so a failure below never leaves an older one looking current.
    if (input.dryRun && !await markDryRunPreparing(evidenceDir, manifest.epoch, runIds).catch(() => false)) {
      console.warn(chalk.yellow(`An older ${dryRunPreparedPath(evidenceDir, manifest.epoch)} could not be marked or removed; it is not this dry run's.`))
    }

    const { audits: prepared, excluded, decisions, heldBack } = await prepareModelAudits({
      evidenceDir, banksDir, manifest, auditor: address,
      resolveAgentOwner: (agentId) => suite.agentOwner(agentId),
      config: input.config.verifier,
      auditWindow: (model) => readAuditWindow(evidenceDir, manifest.epoch, model),
      confirmationHold: (model) => confirmationHoldReason(confirmationHolds.get(model.trim().toLowerCase())),
    })
    leaveUnsent(heldBack)
    if (excluded.length > 0) {
      const byReason = new Map<string, number>()
      for (const entry of excluded) {
        const key = `${entry.model}: ${entry.reason}`
        byReason.set(key, (byReason.get(key) ?? 0) + 1)
      }
      for (const [key, count] of byReason) {
        console.log(chalk.dim(`Held back ${count} seller(s) — ${key}`))
      }
    }

    const signer = input.dryRun ? null : input.signer
    if (!input.dryRun && !signer) throw new Error('a signer is required to submit')
    // Why the contract would no longer take an audit of this epoch, read on the chain right before anything is public.
    const kbfClosed = async () => {
      const current = await suite.registry.currentEpoch()
      return current === audited ? null : `the chain is in epoch ${current} now`
    }
    const billingClosed = async () => (
      await suite.registry.isAuditWindowOpen(audited) ? null : `the billing audit window of epoch ${audited} is closed`
    )
    const publishWhile = (closedReason: () => Promise<string | null>) => (input.target
      ? async (audit: PreparedModelAudit): Promise<AuditPublicationV1> => {
        const assertSubmittable = async () => {
          let closed: string | null
          try {
            closed = await closedReason()
          } catch (error) {
            throw new Error(`could not read the epoch on the chain right before the upload (${asError(error).message}), so nothing of ${audit.model} is published`)
          }
          if (closed) throw new Error(`${closed}, so nothing of ${audit.model} from epoch ${audited} is published: its audit could no longer be recorded`)
        }
        const earlier = published.get(audit.evidenceHash)
        if (earlier) {
          // Public already, for the other contract: this one's window is its own.
          await assertSubmittable()
          return earlier
        }
        // An excessive-price-only audit holds no question set, so nothing is retired with it.
        const retireQuestions = audit.evidence.references.length > 0
        const uploading = publish(evidenceDir, banksDir, manifest, audit, input.target!, assertSubmittable, { retireQuestions })
        published.set(audit.evidenceHash, uploading)
        uploading.catch(() => published.delete(audit.evidenceHash))
        return uploading
      }
      : null)
    const submitAgain = input.runId ? `antseed verifier submit --run-id ${input.runId}` : 'antseed verifier submit'
    const deps = (contract: string, ledgerPath: string, closedReason: () => Promise<string | null>, findIn: (audit: { modelHash: string; evidenceHash: string }) => Promise<{ transactionHash: string; blockNumber: number; evidenceUri?: string } | null>) => ({
      findSubmission: findIn,
      writeEvidence: (audit: PreparedModelAudit) => writeModelAuditEvidence(audit),
      publish: publishWhile(closedReason),
      writeLedger: (value: Parameters<typeof writeModelAuditLedger>[1]) => writeModelAuditLedger(ledgerPath, value),
      warn: (line: string) => console.warn(chalk.yellow(line)),
      log: (kind: 'recovered' | 'submitted', line: string) => console.log(kind === 'recovered' ? chalk.dim(line) : chalk.green(`${contract}: ${line}`)),
      submitAgain,
    })
    // This auditor's own model audits of the epoch, read once per contract and pass (every model's lookup filters them).
    // A row can go out again on the evidence of an audit already sent (after a revocation, or a row held then): the
    // transactions the preparation already counted are not the one this evidence is about to be sent in.
    const ownEvents = (
      read: () => Promise<Array<{ modelHash: string; evidenceHash: string; transactionHash: string; blockNumber: number; evidenceUri: string; epoch: bigint }>>,
      counted: ModuleReports, items: ReadonlyArray<{ audit: PreparedModelAudit }>,
    ) => {
      const sending = new Set(items.map(({ audit }) => normalized(audit.evidenceHash)))
      const countedIn = new Set(counted.events.filter((event) => getAddress(event.auditor) === getAddress(address)).map((event) => normalized(event.transactionHash)))
      let events: ReturnType<typeof read> | null = null
      return async (audit: { modelHash: string; evidenceHash: string }) => {
        events ??= read()
        try {
          return (await events).find((event) => normalized(event.modelHash) === normalized(audit.modelHash)
            && normalized(event.evidenceHash) === normalized(audit.evidenceHash) && event.epoch === audited
            && !(sending.has(normalized(audit.evidenceHash)) && countedIn.has(normalized(event.transactionHash)))) ?? null
        } catch (error) {
          events = null
          throw new Error(`could not check whether this audit is already on-chain, so it is not sent (${asError(error).message})`)
        }
      }
    }

    // KBF V2 first: it has no grace window, so nothing it sends waits on the billing side's reads.
    if (kbf) {
      const reports = await reportsOf(kbfSource)
      disputed = disputedSellers(reports.reports)
      const guards = await guardsOver(kbfSource, reports, memoized(kbfSource.queryModelAudits))
      const kbfItems: Array<{ audit: PreparedModelAudit; original: PreparedModelAudit; results: Awaited<ReturnType<typeof prepareKbfV2>>['results'] }> = []
      for (const audit of prepared) {
        const kbfPrepared = await prepareKbfV2({ suite, self: address, audit, ...guards })
        noteModule(audit, 'kbf', kbfPrepared)
        if (kbfPrepared.audit) kbfItems.push({ audit: kbfPrepared.audit, original: audit, results: kbfPrepared.results })
        else console.log(chalk.dim(`${audit.key}: KBF V2: ${kbfPrepared.reason}`))
      }
      if (input.dryRun) {
        for (const { audit, results } of kbfItems) console.log(`${audit.key}: KBF V2: ${results.length} result(s): ${results.map((r) => `${r.agentId}=${r.verdict}/${r.checks}`).join(' ')}`)
      } else if (kbfItems.length > 0) {
        const contract = getAddress(suite.addresses.kbfAuditsV2)
        const ledgerPath = modelAuditLedgerPath(evidenceDir, manifest.runId, chainId, contract)
        const ledger = await readModelAuditLedger(ledgerPath, { runId: manifest.runId, epoch: manifest.epoch, auditor: address, chainId, contract })
        const itemOf = new Map(kbfItems.map((item) => [item.audit.key, item]))
        await dispatch({
          label: 'KBF V2',
          keys: kbfItems.map(({ audit }) => audit.key),
          send: () => sendModelAudits(kbfItems.map(({ audit }) => ({ audit, previous: ledger.models[audit.key] ?? null })), ledger, {
            ...deps('KBF V2', ledgerPath, kbfClosed, ownEvents(() => suite.kbf.queryModelAudits({ auditor: address, epoch: audited }, firstBlock), reports, kbfItems)),
            recheckBeforeSend: (audit) => recheckKbfV2(suite, address, audit, { ...itemOf.get(audit.key)!, guards: freshGuards(kbfSource) }),
            submit: (audit, evidenceUri) => sendKbfV2({ suite, signer: signer!, audit, results: itemOf.get(audit.key)!.results, evidenceUri }),
          }),
          record: (tally) => {
            result.kbf = tally
            leaveUnsent(tally.unsent.map((line) => `KBF V2: ${line}`))
          },
        })
        if (haltedReason) {
          leaveUnsent([`billing: ${haltedReason}`])
          flushDropped()
          break
        }
      }
    }

    // Then billing, with the excessive-price check: read only now, and only when the runs captured offers.
    const excessive = await excessivePriceRecords({ ...input, audited, runIds, chainId })
    result.excessivePrice += excessive.filter((record) => record.outcome === 'flag').length
    const billingAudits = attachExcessivePrice(prepared, excessive)
    // A top-used model with flags and no audited seller gets a billing audit of its own, so its flags are never silent.
    for (const model of new Set(excessive.filter((record) => record.outcome === 'flag').map((record) => record.model))) {
      if (prepared.some((audit) => normalized(audit.model) === normalized(model))) continue
      const standalone = excessivePriceOnlyAudit({ evidenceDir, runId: manifest.runId, epoch: manifest.epoch, auditor: address, model, records: excessive })
      if (standalone) {
        console.log(chalk.dim(`${model}: no seller of the model was audited in epoch ${manifest.epoch}; its excessive-price flags go out on their own evidence`))
        billingAudits.push(standalone)
      }
    }
    const billingReports = await reportsOf(billingSource)
    const billingGuards = await guardsOver(billingSource, billingReports, memoized(billingSource.queryModelAudits))
    const billingItems: Array<{ audit: PreparedModelAudit; original: PreparedModelAudit; results: Awaited<ReturnType<typeof prepareBilling>>['results'] }> = []
    for (const audit of billingAudits) {
      const billing = await prepareBilling({ suite, self: address, audit, ...billingGuards })
      noteModule(audit, 'billing', billing)
      leaveUnsent(billing.heldFlags.map((line) => `${audit.key} (billing): ${line}`))
      // At most one transaction's rows each: price flags on unaudited sellers can take a part past the limit.
      if (billing.audit) billingItems.push(...splitBillingAudit(billing.audit, billing.results).map((chunk) => ({ ...chunk, original: audit })))
      else console.log(chalk.dim(`${audit.key}: billing: ${billing.reason}`))
    }
    // This epoch's drops, once.
    flushDropped()
    if (input.dryRun) {
      for (const { audit, results } of billingItems) console.log(`${audit.key}: billing epoch ${audit.expectedEpoch}: ${results.map((r) => `${r.agentId}=${r.verdict}/${r.faultFlags}`).join(' ')}`)
      // What the preparation decided, row by row, for a dry-run report. Best effort: a failed write only warns.
      try {
        await writeDryRunPrepared(evidenceDir, manifest.epoch, { runIds, ...decisionsAfterGuards(decisions, outcomes) })
      } catch (error) {
        console.warn(chalk.yellow(`Could not write what this dry run prepared: ${asError(error).message}`))
      }
      continue
    }
    if (billingItems.length > 0) {
      const contract = getAddress(suite.addresses.billingAudits)
      const ledgerPath = modelAuditLedgerPath(evidenceDir, manifest.runId, chainId, contract)
      const ledger = await readModelAuditLedger(ledgerPath, { runId: manifest.runId, epoch: manifest.epoch, auditor: address, chainId, contract })
      const itemOf = new Map(billingItems.map((item) => [item.audit.key, item]))
      await dispatch({
        label: 'billing',
        keys: billingItems.map(({ audit }) => audit.key),
        send: () => sendModelAudits(billingItems.map(({ audit }) => ({ audit, previous: ledger.models[audit.key] ?? null })), ledger, {
          ...deps('billing', ledgerPath, billingClosed, ownEvents(() => suite.billing.queryBillingModelAudits({ auditor: address, epoch: audited }, auditedFirstBlock), billingReports, billingItems)),
          recheckBeforeSend: (audit) => recheckBilling(suite, address, audit, { ...itemOf.get(audit.key)!, guards: freshGuards(billingSource) }),
          submit: (audit, evidenceUri) => sendBilling({ suite, signer: signer!, audit, results: itemOf.get(audit.key)!.results, evidenceUri }),
        }),
        record: (tally) => {
          result.billing.push(tally)
          leaveUnsent(tally.unsent.map((line) => `billing: ${line}`))
        },
      })
    }
  }
  if (input.confirm && pending.length > 0) {
    await input.confirm(pending.reduce((sum, entry) => sum + entry.keys.length, 0))
    for (const entry of pending) await runBatch(entry)
  }
  const current = sources.find((source) => source.kbf)
  if (current) {
    if (!input.dryRun) await recordSubmitOutcome(evidenceDir, current.manifest.epoch, current.runIds, unsent)
    try {
      const path = await writeEpochOverview(evidenceDir, current.manifest.epoch, undefined, disputed)
      if (path) console.log(chalk.cyan(`Epoch overview (all runs this epoch): ${path}`))
    } catch (error) {
      console.warn(chalk.yellow(`Could not write the epoch overview: ${asError(error).message}`))
    }
  }
  if (input.dryRun) console.log(chalk.dim('Dry run complete; nothing was published or sent.'))
  return result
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

/**
 * The excessive-price check of one audited epoch: the offers its runs captured, judged against the last finished
 * epoch's usage share (cached on disk once read: `previousEpochVolume`). Empty when the runs captured no offer, and when
 * the check cannot run, its captured offers unreadable included (said, and billing goes out without it).
 */
async function excessivePriceRecords(input: SubmitV2Input & { audited: bigint; runIds: readonly string[]; chainId: bigint }): Promise<ExcessivePriceRecordV1[]> {
  try {
    const offers = await readCapturedOffers(input.evidenceDir, input.runIds)
    if (offers.length === 0) return []
    const crypto = requireCryptoConfig(input.config, input.rpcUrl ? { rpcUrl: input.rpcUrl } : {})
    if (!crypto.channelsContractAddress) {
      console.warn(chalk.yellow('The excessive-price check could not run: no channels contract is configured'))
      return []
    }
    const models = new Map<string, string[]>()
    for (const model of new Set(offers.map((offer) => offer.model))) {
      const names = new Set(builtInModelNames(model))
      const vendorQualified = model.includes('/')
      for (const offer of offers) {
        if (normalized(offer.model) !== normalized(model)) continue
        names.add(offer.offer.service)
        if (offer.cap.upstreamModel) {
          names.add(offer.cap.upstreamModel)
          if (!vendorQualified) {
            const slash = offer.cap.upstreamModel.indexOf('/')
            if (slash >= 0) names.add(offer.cap.upstreamModel.slice(slash + 1))
          }
        }
      }
      models.set(model, [...names])
    }
    const verifier = input.config.verifier
    const read = await previousEpochVolume({
      suite: input.suite, provider: input.suite.provider, epoch: input.audited, chainId: input.chainId,
      channelsAddress: crypto.channelsContractAddress, channelsDeployBlock: crypto.channelsDeployBlock ?? 0,
      cacheDir: join(input.evidenceDir, 'chain-cache'),
      ...(verifier?.predecessorLookbackBlocks ? { lookbackBlocks: verifier.predecessorLookbackBlocks } : {}),
      ...(verifier?.logQueryChunkBlocks ? { chunkBlocks: verifier.logQueryChunkBlocks } : {}),
    })
    if (!read) return []
    const agentIds = [...new Set(offers.map((offer) => offer.agentId).filter((id): id is string => Boolean(id)))]
    const owners = await input.suite.agentOwners(agentIds.map((id) => BigInt(id)))
    const sellerByAgent = new Map<string, string>()
    agentIds.forEach((id, index) => {
      const owner = owners[index]
      if (typeof owner === 'string') sellerByAgent.set(id, owner)
    })
    const records = judgeCapturedOffers({
      epoch: input.audited,
      offers,
      usage: sellerUsageShare(read, models, sellerByAgent),
      ...(verifier?.excessivePriceRatio !== undefined ? { ratio: verifier.excessivePriceRatio } : {}),
      ...(verifier?.excessivePriceMinVolumeUsd !== undefined
        ? { minModelVolumeUsdc: microUsd(verifier.excessivePriceMinVolumeUsd) }
        : {}),
    })
    const path = await writeExcessivePriceFile(input.evidenceDir, input.audited.toString(), records)
    console.log(chalk.dim(`Excessive-price check: ${records.length} offer(s) judged, ${records.filter((r) => r.outcome === 'flag').length} flagged, epoch ${read.epoch}'s volume ${read.cached ? 'from the cache' : 'read from the chain'} (${path})`))
    return records
  } catch (error) {
    console.warn(chalk.yellow(`The excessive-price check could not run: ${asError(error).message}; billing results go out without it`))
    return []
  }
}

/**
 * The service names a model is settled under: the built-in model's name and aliases, or the name alone. Only the
 * models of captured offers need a usage share, so the configured model list is not read.
 */
function builtInModelNames(model: string): string[] {
  const key = findAuditedModelKey(model)
  const entry = key ? auditedModels()[key] : undefined
  return key && entry ? [key, ...(entry.serviceAliases ?? [])] : [model.trim()]
}
