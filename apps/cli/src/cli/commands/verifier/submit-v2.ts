import chalk from 'chalk'
import { getAddress, type AbstractSigner } from 'ethers'
import { fetchIpfsText } from '@antseed/model-verifier'
import { AUDITOR_ROLE, VERIFIER_VERDICT, type VerificationV2Suite, type VerifierVerdict } from '@antseed/node/payments'
import type { AntseedConfig } from '../../../config/types.js'
import { readAuditWindow } from '../../../verifier/audit-window.js'
import { readVerifierRunManifest, type VerifierRunManifestV1 } from '../../../verifier/audit-artifacts.js'
import { loadEpochState } from '../../../verifier/epoch-plan.js'
import { closeFinishedWindowsRecovering } from '../../../verifier/first-look-recovery.js'
import {
  modelAuditEvidencePath, modelAuditLedgerPath, prepareModelAudits, readModelAuditLedger, resultTimeKey, writeModelAuditEvidence, writeModelAuditLedger,
  type AuditPublicationV1, type ModelAuditLedgerV1, type PreparedModelAudit, type PreparedRowDecisionV1,
} from '../../../verifier/model-audit.js'
import { confirmationHoldReason, confirmationTurnKey, confirmationsHoldingSubmit } from '../../../verifier/confirmation-hold.js'
import { chainNow } from '../../../verifier/chain-clock.js'
import { DIFF_HOLD_EPOCHS } from '../../../verifier/diff-hold.js'
import { writeEpochOverview } from '../../../verifier/epoch-overview.js'
import { dryRunPreparedPath, markDryRunPreparing, recordSubmitOutcome, writeDryRunPrepared } from '../../../verifier/epoch-submission-record.js'
import { configuredVerifierModels } from '../../../verifier/model-config.js'
import { readModuleReports, type ModuleReports } from '../../../verifier/module-reports.js'
import { VERDICT_NAMES, disputedSellers, dropSettledConfirmations, ownResultTallies } from '../../../verifier/pending-confirmations.js'
import { createPublishedFlagReader } from '../../../verifier/same-check.js'
import type { TestTimingConfig } from '../../../verifier/test-timing.js'
import { prepareKbfV2, recheckKbfV2, sendKbfV2 } from '../../../verifier/publish/kbf-v2.js'
import { confirmationTurns, moduleGuards } from '../../../verifier/publish/module-guards.js'
import { projectModel } from '../../../verifier/publish/projection.js'
import type { DroppedRow, ModuleGuards } from '../../../verifier/publish/v2-common.js'
import { v2ReportSource, type V2ReportSource } from '../../../verifier/run-chain.js'
import { isLocalUrl } from '../../../verifier/test-publication.js'
import { asError, normalized } from '../../../verifier/utils.js'
import { requireCryptoConfig } from '../../payment-utils.js'
import {
  epochSubmissionManifest, pendingTransactionCount, publish, sendModelAudits, validateRunEpoch, warnUnsentPreviousEpoch,
  type EpochWindow, type PublicationTarget, type SendLoopTally,
} from './submit-workflow.js'

/**
 * What `verifier submit` does: it sends the model verdicts of the current epoch's runs to the KBF V2 audits, which take
 * no other epoch. With `runId`, only that run is submitted.
 *
 * Every transaction is prepared first; with `confirm`, it is asked once with their number before any is sent. The rows go
 * through the guards (`moduleGuards`) when they are prepared, and again on reports read right before each send. What a
 * submit leaves unsent is recorded, so the next epoch's first submit says it.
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
  /** IPFS publication; null when off (a DIFF is then held). */
  target: PublicationTarget | null
  testGatewayUrl?: string
  dryRun: boolean
  runId?: string
  /** Pre-resolved epoch window and submission source (when `submit.ts` checked for completed runs before unlocking credentials). */
  prefetched?: { window: EpochWindow; submission: V2SubmissionSource }
  /** Asked once with the number of transactions before any is sent; it throws to cancel. */
  confirm?: (count: number) => Promise<void>
  /** Delay between the two pending-nonce reads (`pendingTransactionCount`); tests override to 0. */
  pendingTxSettleMs?: number
}

/** What one submit sends: its manifest and the runs it holds. */
export interface V2SubmissionSource {
  manifest: VerifierRunManifestV1
  runIds: string[]
  /** Results the epoch still holds for a later submit (a confirmation waiting for its re-check). */
  held: string[]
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
    source = { manifest, runIds: [manifest.runId], held: [] }
  } else {
    source = await epochSubmissionManifest(input.evidenceDir, input.window.epoch, input.testTiming)
  }
  if (source) validateRunEpoch(source.manifest, input.window)
  return source
}

export interface SubmitV2Result {
  /** What the sends did; null when there was nothing to send. */
  tally: SendLoopTally | null
  /** Prepared results the guards left out. */
  dropped: Array<DroppedRow & { model: string }>
}

function deferredTally(keys: readonly string[], reason: string): SendLoopTally {
  return {
    submitted: 0, recovered: 0, rerun: 0, failed: keys.length, notMined: 0, deferred: keys.length, held: 0, heldForRun: 0,
    unsent: keys.map((key) => `${key}: ${reason}`),
  }
}

/** A run that waited less than the rules is never submitted off a local fork, whatever the config says now. */
function refuseShortenedRuns(manifest: VerifierRunManifestV1, input: Pick<SubmitV2Input, 'config' | 'rpcUrl' | 'testTiming'>): void {
  if (input.testTiming || !manifest.testTiming) return
  const { rpcUrl } = requireCryptoConfig(input.config, input.rpcUrl ? { rpcUrl: input.rpcUrl } : {})
  if (isLocalUrl(rpcUrl)) return
  throw new Error(`run ${manifest.runId} waited less than the audit rules (verifier.testTiming), so it is submitted only to a local fork: `
    + `the chain RPC must be on this machine (127.0.0.1 or localhost), not ${new URL(rpcUrl).host}`)
}

/** What became of one model audit, as a dry run's record reads it. */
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
 * the previous epoch when `runId` is omitted, reads the epoch boundaries, and loads the submission source.
 */
export async function prepareV2Submission(input: {
  suite: VerificationV2Suite
  evidenceDir: string
  testTiming?: TestTimingConfig | null
  runId?: string
}): Promise<{ window: EpochWindow; submission: V2SubmissionSource | null }> {
  const { suite, evidenceDir, testTiming, runId } = input
  const epoch = await suite.registry.currentEpoch()
  if (!runId) await warnUnsentPreviousEpoch(evidenceDir, epoch)
  const [epochStartedAt, epochEndsAt] = (await Promise.all([
    suite.registry.epochStartTime(epoch),
    suite.registry.epochStartTime(epoch + 1n),
  ])).map(Number) as [number, number]
  const window: EpochWindow = { epoch, startedAt: epochStartedAt, endsAt: epochEndsAt }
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
 * The ledger key (and evidence path) a model audit is recorded under. Which results are sent depends on the chain, so the
 * same epoch submission can send a model more than once. A key whose audit is already submitted with other evidence is
 * kept as it is, and the next audit gets `<key>~2`, `<key>~3`, ...: its audit times are still needed (`sentAuditTimes`).
 * An unfinished attempt keeps its key, and `earlierAttemptToCheck` looks for it on the chain first.
 */
export function withLedgerKey(
  audit: PreparedModelAudit, ledger: Pick<ModelAuditLedgerV1, 'models'>, evidenceDir: string, runId: string,
): PreparedModelAudit {
  let key = audit.key
  for (let attempt = 2; ; attempt += 1) {
    const previous = ledger.models[key]
    if (!previous || previous.status !== 'submitted' || normalized(previous.evidenceHash) === normalized(audit.evidenceHash)) break
    key = `${audit.key}~${attempt}`
  }
  return key === audit.key ? audit : { ...audit, key, evidencePath: modelAuditEvidencePath(evidenceDir, runId, key) }
}

export async function submitV2(input: SubmitV2Input): Promise<SubmitV2Result> {
  const { suite, evidenceDir, banksDir, address } = input
  const signer = input.dryRun ? null : input.signer
  if (!input.dryRun && !signer) throw new Error('a signer is required to submit')
  const result: SubmitV2Result = { tally: null, dropped: [] }
  await suite.assertWiring()
  await suite.refreshAuditorRegistry?.()

  const { window, submission } = input.prefetched ?? await prepareV2Submission({
    suite, evidenceDir, testTiming: input.testTiming, ...(input.runId ? { runId: input.runId } : {}),
  })
  const { epoch, startedAt: epochStartedAt, endsAt: epochEndsAt } = window
  if (!submission) {
    console.log(chalk.dim('Nothing to submit: no verifier run completed this epoch yet.'))
    return result
  }
  const { manifest, runIds } = submission
  refuseShortenedRuns(manifest, input)

  // Live submissions require an approved KBF auditor; fail loudly before marking any runs covered.
  if (!input.dryRun && !await suite.auditorRegistry.canActAt(address, epoch, AUDITOR_ROLE.KBF)) {
    throw new Error(`${address} does not hold the KBF auditor role in epoch ${epoch}`)
  }

  // What this submit leaves unsent (`recordSubmitOutcome`).
  const unsent: string[] = [...submission.held]

  const source = v2ReportSource(suite, epoch, { dataDir: input.dataDir ?? null })
  const secondsLeftInEpoch = epochEndsAt - await chainNow(suite.provider)
  const readReports = async (): Promise<ModuleReports> => readModuleReports(source, {
    epoch, epochStartedAt, now: await chainNow(suite.provider), auditor: address,
    auditedModels: configuredVerifierModels(input.config.verifier), timing: input.testTiming,
  })
  // Read once for the preparation; every send reads them again (`recheckKbfV2`), incrementally via the event cache.
  let firstReports: ModuleReports | null = null
  const reportsOnce = async (): Promise<ModuleReports> => { firstReports ??= await readReports(); return firstReports }
  const fetchText = (cidPath: string) => fetchIpfsText(cidPath, input.testGatewayUrl ? { ipfsGateway: input.testGatewayUrl } : {})
  const guardsOver = (reports: ModuleReports, queryModelAudits = source.queryModelAudits): Promise<ModuleGuards> => moduleGuards({
    source, reports, auditor: address, epoch, evidenceDir,
    reader: createPublishedFlagReader({ provider: source.provider, reportRound: source.reportRound, queryModelAudits }, fetchText),
    diffHoldEpochs: input.config.verifier?.diffHoldEpochs ?? DIFF_HOLD_EPOCHS,
    timing: input.testTiming,
  })

  const epochState = await loadEpochState(evidenceDir, manifest.epoch, input.testTiming)
  // Close audit windows whose sellers are all finished (or that the end of the epoch closes).
  if (!input.dryRun) {
    for (const closed of await closeFinishedWindowsRecovering({
      evidenceDir, epoch: manifest.epoch, state: epochState, secondsLeftInEpoch, timing: input.testTiming,
    })) console.log(chalk.green(`${closed.model}: audit window closed (${closed.closeReason})`))
  }
  const holdsFor = (stillMine: Parameters<typeof confirmationsHoldingSubmit>[0]['stillMine']) => confirmationsHoldingSubmit({
    state: epochState, secondsLeftInEpoch, stillMine, timing: input.testTiming,
  })
  let confirmationHolds = holdsFor(null)
  if (confirmationHolds.size > 0) {
    try {
      const turns = confirmationTurns(await dropSettledConfirmations((await reportsOnce()).pending, source, epoch))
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

  const reports = await reportsOnce()
  const guards = await guardsOver(reports, memoized(source.queryModelAudits))
  const { audits: prepared, excluded, decisions, heldBack } = await prepareModelAudits({
    evidenceDir, banksDir, manifest, auditor: address,
    resolveAgentOwner: (agentId) => suite.agentOwner(agentId),
    config: input.config.verifier,
    auditWindow: (model) => readAuditWindow(evidenceDir, manifest.epoch, model),
    confirmationHold: (model) => confirmationHoldReason(confirmationHolds.get(model.trim().toLowerCase())),
    sameCheck: guards.sameCheck,
    projectCandidate: (readings) => {
      const model = projectModel(readings)
      return { verdict: model.value, flaggedBy: model.flaggedBy, passedBy: model.passedBy }
    },
  })
  unsent.push(...heldBack)
  const byReason = new Map<string, number>()
  for (const entry of excluded) {
    const key = `${entry.model}: ${entry.reason}`
    byReason.set(key, (byReason.get(key) ?? 0) + 1)
  }
  for (const [key, count] of byReason) console.log(chalk.dim(`Held back ${count} seller(s) — ${key}`))

  const chainId = (await suite.provider.getNetwork()).chainId
  const contract = getAddress(suite.addresses.kbfAuditsV2)
  const ledgerPath = modelAuditLedgerPath(evidenceDir, manifest.runId, chainId, contract)
  const ledger = await readModelAuditLedger(ledgerPath, { runId: manifest.runId, epoch: manifest.epoch, auditor: address, chainId, contract })
  const items: Array<{
    audit: PreparedModelAudit
    original: PreparedModelAudit
    results: Awaited<ReturnType<typeof prepareKbfV2>>['results']
    claimedSameAgents: ReadonlyMap<bigint, { serviceHash: string; service: string }>
  }> = []
  const outcomes: ModelOutcome[] = []
  const roleLostKeys: string[] = []
  const allowDiff = input.target !== null
  const claimedSameByModel = new Map<string, Map<bigint, { serviceHash: string; service: string }>>()
  for (const audit of prepared) {
    const modelKey = normalized(audit.modelHash)
    const modelClaimed = claimedSameByModel.get(modelKey) ?? new Map<bigint, { serviceHash: string; service: string }>()
    claimedSameByModel.set(modelKey, modelClaimed)
    const claimedBeforePart = new Map(modelClaimed)
    const kbf = await prepareKbfV2({ suite, self: address, audit, allowDiff, claimedSameAgents: claimedBeforePart, ...guards })
    for (const drop of kbf.dropped) {
      console.log(chalk.dim(`${audit.model} agent ${drop.agentId}: left out: ${drop.reason}`))
      if (drop.held) unsent.push(`${audit.model} ${drop.agentId}: ${drop.reason}`)
      result.dropped.push({ ...drop, model: audit.model })
    }
    if (kbf.closed) unsent.push(`${audit.key}: ${kbf.reason}`)
    if (kbf.noRole) {
      unsent.push(`${audit.key}: ${kbf.reason}`)
      roleLostKeys.push(audit.key)
    }
    outcomes.push({
      model: audit.model, sent: kbf.results, dropped: kbf.dropped,
      none: kbf.audit || kbf.dropped.length > 0 ? null : kbf.closed ? 'epoch-over' : 'no-role',
    })
    if (kbf.audit) {
      const serviceByKey = new Map(kbf.audit.evidence.results.map((row) => [resultTimeKey(row.agentId, row.serviceHash), row.service]))
      for (const row of kbf.results) {
        if (row.verdict === VERIFIER_VERDICT.SAME && !modelClaimed.has(row.agentId)) {
          modelClaimed.set(row.agentId, {
            serviceHash: row.serviceHash,
            service: serviceByKey.get(resultTimeKey(row.agentId, row.serviceHash)) ?? row.serviceHash,
          })
        }
      }
      items.push({
        audit: withLedgerKey(kbf.audit, ledger, evidenceDir, manifest.runId),
        original: audit,
        results: kbf.results,
        claimedSameAgents: claimedBeforePart,
      })
    } else console.log(chalk.dim(`${audit.key}: ${kbf.reason}`))
  }

  // Reconcile unfinished ledger entries that already mined on-chain even when all rows of that
  // model were filtered out as already-on-chain (otherwise `items` is empty and recovery never runs).
  let preRecovered = 0
  if (!input.dryRun) {
    const queuedKeys = new Set(items.map(({ audit }) => audit.key))
    const unsubmitted = Object.entries(ledger.models).filter(
      ([key, entry]) => !queuedKeys.has(key) && entry.status !== 'submitted' && Boolean(entry.evidenceHash),
    )
    if (unsubmitted.length > 0) {
      const findAttempt = ownSubmissions({ source, reports, items: [], auditor: address, epoch, epochStartedAt })
      let ledgerDirty = false
      for (const [key, entry] of unsubmitted) {
        const sent = await findAttempt({ modelHash: entry.modelHash, evidenceHash: entry.evidenceHash })
        if (!sent) continue
        ledger.models[key] = {
          ...entry,
          status: 'submitted',
          error: null,
          transactionHash: sent.transactionHash,
          blockNumber: sent.blockNumber,
        }
        ledgerDirty = true
        preRecovered += 1
        console.log(chalk.dim(`${key}: recovered earlier on-chain submission (${sent.transactionHash})`))
      }
      if (ledgerDirty) await writeModelAuditLedger(ledgerPath, ledger)
    }
  }

  if (input.dryRun) {
    for (const { audit, results } of items) {
      console.log(`${audit.key}: ${results.length} result(s): ${results.map((row) => `${row.agentId}=${row.verdict}/${row.checks}`).join(' ')}`)
    }
    try {
      await writeDryRunPrepared(evidenceDir, manifest.epoch, { runIds, ...decisionsAfterGuards(decisions, outcomes) })
    } catch (error) {
      console.warn(chalk.yellow(`Could not write what this dry run prepared: ${asError(error).message}`))
    }
  } else if (roleLostKeys.length > 0 && items.length === 0) {
    result.tally = deferredTally(roleLostKeys, `${address} does not hold the KBF auditor role in epoch ${epoch}`)
  } else if (items.length > 0) {
    await input.confirm?.(items.length)
    const halted = await pendingTransactionReason(suite, await signer!.getAddress(), input.pendingTxSettleMs)
    const itemOf = new Map(items.map((item) => [item.audit.key, item]))
    result.tally = halted ? deferredTally([...itemOf.keys()], halted) : await sendModelAudits(
      items.map(({ audit }) => ({ audit, previous: ledger.models[audit.key] ?? null })), ledger, {
        findSubmission: ownSubmissions({ source, reports, items, auditor: address, epoch, epochStartedAt }),
        writeEvidence: (audit) => writeModelAuditEvidence(audit),
        publish: input.target ? publishWhileOpen({ suite, epoch, evidenceDir, banksDir, manifest, target: input.target }) : null,
        writeLedger: (value) => writeModelAuditLedger(ledgerPath, value),
        warn: (line) => console.warn(chalk.yellow(line)),
        log: (kind, line) => console.log(kind === 'recovered' ? chalk.dim(line) : chalk.green(line)),
        submitAgain: input.runId ? `antseed verifier submit --run-id ${input.runId}` : 'antseed verifier submit',
        recheckBeforeSend: (audit) => recheckKbfV2(suite, address, audit, {
          ...itemOf.get(audit.key)!, allowDiff, guards: async () => guardsOver(await readReports()),
        }),
        submit: (audit, evidenceUri) => sendKbfV2({ suite, signer: signer!, audit, results: itemOf.get(audit.key)!.results, evidenceUri }),
      },
    )
    if (roleLostKeys.length > 0) {
      result.tally.failed += roleLostKeys.length
      result.tally.unsent.push(...roleLostKeys.map((key) => `${key}: ${address} does not hold the KBF auditor role in epoch ${epoch}`))
    }
    unsent.push(...result.tally.unsent)
    if (result.tally.deferred > 0 && !halted) {
      console.warn(chalk.yellow(`${result.tally.deferred} model(s) were not sent after the unmined transaction; the next submit or watch tick sends them.`))
    }
  }
  if (preRecovered > 0) {
    if (result.tally) result.tally.recovered += preRecovered
    else result.tally = { submitted: 0, recovered: preRecovered, rerun: 0, failed: 0, notMined: 0, deferred: 0, held: 0, heldForRun: 0, unsent: [] }
  }

  if (!input.dryRun) {
    await recordSubmitOutcome(evidenceDir, manifest.epoch, runIds, unsent)
    await printConfirmations(readReports, source, address, prepared)
  }
  try {
    const path = await writeEpochOverview(evidenceDir, manifest.epoch, undefined, disputedSellers(reports.reports))
    if (path) console.log(chalk.cyan(`Epoch overview (all runs this epoch): ${path}`))
  } catch (error) {
    console.warn(chalk.yellow(`Could not write the epoch overview: ${asError(error).message}`))
  }
  if (input.dryRun) console.log(chalk.dim('Dry run complete; nothing was published or sent.'))
  return result
}

async function pendingTransactionReason(suite: VerificationV2Suite, sender: string, settleMs?: number): Promise<string | null> {
  const pending = await pendingTransactionCount(suite, sender, settleMs)
  if (pending === 0) return null
  console.warn(chalk.yellow(pending === null
    ? `Could not read whether ${sender} has a transaction still pending, so nothing is sent this time, `
      + 'to be sure no audit goes out twice. The next `antseed verifier submit` or watch tick tries again.'
    : `${pending} transaction(s) from ${sender} are still pending, perhaps an earlier submit's. `
      + 'Nothing is sent until they are mined or dropped, so no audit goes out twice; the next `antseed verifier submit` or watch tick checks again. '
      + 'If one stays stuck, replace it: send 0 ETH to your own address on the same nonce (`cast nonce --block latest <address>`) with a higher fee, '
      + 'or wait until the RPC drops it. Results not sent by the end of the epoch are lost.'))
  return pending === null ? 'not sent: could not check pending transactions' : 'not sent while earlier transaction(s) are pending'
}

function publishWhileOpen(input: {
  suite: VerificationV2Suite; epoch: bigint; evidenceDir: string; banksDir: string; manifest: VerifierRunManifestV1; target: PublicationTarget
}): (audit: PreparedModelAudit) => Promise<AuditPublicationV1> {
  return (audit) => publish(input.evidenceDir, input.banksDir, input.manifest, audit, input.target, async () => {
    let current: bigint
    try {
      current = await input.suite.registry.currentEpoch()
    } catch (error) {
      throw new Error(`could not read the epoch on the chain right before the upload (${asError(error).message}), so nothing of ${audit.model} is published`)
    }
    if (current !== input.epoch) {
      throw new Error(`the chain is in epoch ${current} now, so nothing of ${audit.model} from epoch ${input.epoch} is published: its audit could no longer be recorded`)
    }
  })
}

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
      throw new Error(`could not check whether this audit is already on-chain, so it is not sent (${asError(error).message})`)
    }
  }
}

async function printConfirmations(
  readReports: () => Promise<ModuleReports>, source: V2ReportSource, auditor: string, audits: readonly PreparedModelAudit[],
): Promise<void> {
  if (audits.length === 0) return
  try {
    const [{ reports }, voter] = await Promise.all([readReports(), source.payoutOf(auditor)])
    console.log(chalk.bold('Confirmations (distinct auditor payout addresses reporting each result this epoch)'))
    for (const [hash, model] of new Map(audits.map((audit) => [normalized(audit.modelHash), audit.model]))) {
      const results = ownResultTallies({ reports, auditor: voter, modelHash: hash })
      const waiting = results.filter(({ tally }) => tally.reports < tally.required)
      console.log(`  ${model}: ${results.length - waiting.length} recorded, ${waiting.length} waiting for another auditor`)
      for (const { agentId, tally } of waiting) console.log(chalk.dim(`    agent ${agentId}: ${tally.verdict} ${tally.reports}/${tally.required}`))
    }
  } catch (error) {
    console.warn(chalk.yellow(`Could not read confirmations: ${asError(error).message}`))
  }
}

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
