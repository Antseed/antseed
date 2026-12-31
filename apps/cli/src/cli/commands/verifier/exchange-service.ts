import { join } from 'node:path'
import { readFile } from 'node:fs/promises'
import chalk from 'chalk'
import { getAddress, isError, recoverAddress, type AbstractSigner, type TypedDataDomain } from 'ethers'
import { VERIFIER_VERDICT, modelHash, signedAuditBatches, type KbfAuditsV2Client, type SignedIntegrityAudit, type SignedModelAudit, type VerificationV2Suite } from '@antseed/node/payments'
import { fetchIpfsBytes } from '@antseed/model-verifier'
import { acquirePidFileLock, LockHeldError, writeBytesAtomic } from '../../../verifier/atomic-files.js'
import { answersChannel, auditsToSend, isThirdOpinion, mayAuditorSend, withoutUnsentDiffs, type AuditBundle } from '../../../verifier/channel/bundle.js'
import { EVIDENCE_FILE_NAME, decryptEvidence, encryptEvidence, encryptedPublication, packEvidence, unpackEvidence } from '../../../verifier/channel/evidence.js'
import { SignedAuditSchema, type EvidenceFile, type SignedAudit } from '../../../verifier/channel/messages.js'
import type { HeldAudit } from '../../../verifier/channel/own-state.js'
import {
  LAPSE_SECONDS, auditKind, hasLapsed, isOnline, openAudits, overdueAt, withChannelReports, type ServiceAnswer, type ServiceAuditKind, type SignedServiceAudit,
} from '../../../verifier/channel/reports.js'
import type { ChannelView } from '../../../verifier/channel/view.js'
import { modelAuditLedgerPath, readModelAuditLedger, resultTimeKey, writeModelAuditEvidence, writeModelAuditLedger } from '../../../verifier/model-audit.js'
import { configuredVerifierModels } from '../../../verifier/model-config.js'
import { readModuleReports, type ModuleReports } from '../../../verifier/module-reports.js'
import { reportKey } from '../../../verifier/pending-confirmations.js'
import type { PreparedVerificationPublication } from '../../../verifier/ipfs-publication.js'
import { retireEpochQuestionSet } from '../../../verifier/probe-bank.js'
import { revertReason } from '../../../verifier/publish/outcome.js'
import { raisedByTest } from '../../../verifier/publish/projection.js'
import { v2ConfiguredSources, type V2ReportSource } from '../../../verifier/run-chain.js'
import { verifierRunLockPath, type SubmitStageError } from '../../../verifier/health.js'
import { asError, normalized } from '../../../verifier/utils.js'
import { ExchangeFailure, dropHeld, inStage, removePackages, stageErrorsOf, type AuditToHold, type ExchangeContext, type ExchangeModule } from './exchange-context.js'
import { pendingTransactionReason, prepareV2Audits, prepareV2Submission, refuseShortenedRuns, splitForChannel, verdictLabel, type PreparedItem, type SubmitV2Result } from './submit-v2.js'
import { sendWithBalance } from './submit-health.js'
import { packageAudit, pendingTransactionCount, publishedQuestions, upload } from './submit-workflow.js'

/** A contract's client, as an exchange uses it. */
interface AuditClient<K extends ServiceAuditKind> extends Pick<KbfAuditsV2Client, 'signingDomain' | 'errorName'> {
  serviceStatus(agentId: bigint, serviceHash: string): Promise<{ verdict: number; validUntilEpoch: bigint; updatedAt: bigint }>
  simulateSubmit(from: string, audits: ReadonlyArray<Submission<K>>): Promise<void>
}

/** An audit as its sender sends it: with the link to its evidence, and its own without the signature. */
type Submission<K extends ServiceAuditKind> = SignedServiceAudit<K> & { evidenceUri: string; signature: string }

/** What this exchange was about to do is no longer due. The next one decides again, so it is no failure. */
class OvertakenError extends Error {}

/** What differs between the contracts whose audits are exchanged. */
export interface ServiceExchangeSpec<K extends ServiceAuditKind> {
  kind: K
  /** The role its auditors hold (`AUDITOR_ROLE`). */
  role: number
  client: (suite: VerificationV2Suite) => AuditClient<K>
  sign: (signer: AbstractSigner, domain: TypedDataDomain, input: {
    expectedEpoch: bigint; modelHash: string; evidenceHash: string; results: PreparedItem<K>['results']
  }) => Promise<SignedModelAudit | SignedIntegrityAudit>
  hash: (domain: TypedDataDomain, audit: SignedServiceAudit<K>) => string
  submit: (suite: VerificationV2Suite, signer: AbstractSigner, audits: ReadonlyArray<Submission<K>>) => Promise<{ hash: string; blockNumber: number | null }>
}

/**
 * One contract's part of `verifier exchange`: its audits with a DIFF, or with an answer to another auditor's, are signed,
 * shared and sent together with the answer. DIFF and SAME stand for the billing audits' FAULT and CLEAN too.
 */
export function serviceExchange<K extends ServiceAuditKind>(spec: ServiceExchangeSpec<K>): ExchangeModule {
  const { kind } = spec
  type Audit = SignedServiceAudit<K>
  type Item = PreparedItem<K>
  type Bundle = AuditBundle<Audit>
  const isOfKind = (audit: SignedAudit): audit is Audit => audit.kind === kind

  return { role: spec.role, settle, hold, send }

  function heldAudits({ own }: ExchangeContext): Array<HeldAudit & { audit: Audit }> {
    return own.audits.filter((held): held is HeldAudit & { audit: Audit } => isOfKind(held.audit))
  }

  /** This contract's reports on-chain. */
  function chainReports({ suite, window, dataDir }: ExchangeContext): V2ReportSource {
    return v2ConfiguredSources(suite, window.epoch, { dataDir }).find((source) => auditKind(source) === kind)!
  }

  /**
   * Notes the held audits that are on-chain in the submit ledger, whoever sent them, and stops holding them. So it does with
   * third opinions, lapsed audits and answers to a DIFF that is never sent: what may still go out of them is prepared again.
   */
  async function settle(context: ExchangeContext): Promise<void> {
    const held = heldAudits(context)
    if (held.length === 0) return
    // One that this auditor's own transaction may still record is kept. Read before the chain's audits: what is mined after it is among them.
    const isSending = await pendingTransactionCount(context.suite, context.auditor) !== 0
    const chain = chainReports(context)
    const from = await epochStartBlock(context, chain)
    const events = new Map((await chain.queryModelAudits({ auditor: context.auditor }, from)).map((event) => [normalized(event.evidenceHash), event]))
    const chainId = (await context.suite.provider.getNetwork()).chainId
    for (const { audit, ...entry } of held) {
      const event = events.get(audit.evidenceHash)
      if (!event) continue
      // Which run it came from is not known after a rebuild (`exchange.ts`).
      if (!entry.runId) {
        console.log(chalk.green(`${entry.key}: on-chain (${event.transactionHash})`))
        continue
      }
      const path = modelAuditLedgerPath(context.evidenceDir, entry.runId, chainId, chain.contractAddress)
      const ledger = await readModelAuditLedger(path, {
        runId: entry.runId, epoch: String(audit.epoch), auditor: context.auditor, chainId, contract: getAddress(chain.contractAddress),
      })
      ledger.models[entry.key] = {
        key: entry.key, model: entry.model, modelHash: audit.modelHash, evidenceHash: audit.evidenceHash, evidencePath: entry.evidencePath,
        resultCount: audit.serviceResults.length, evidenceUri: event.evidenceUri, ...(entry.auditedAt ? { auditedAt: entry.auditedAt } : {}),
        status: 'submitted', transactionHash: event.transactionHash, blockNumber: event.blockNumber, error: null, lastAttemptAt: new Date().toISOString(),
      }
      await writeModelAuditLedger(path, ledger)
      console.log(chalk.green(`${entry.key}: on-chain (${event.transactionHash})`))
    }
    const view = await context.view()
    const reports = await reportsOf(context, view)
    const now = await context.now()
    const isLapsed = (audit: SignedServiceAudit) => hasLapsed(audit, now, context.window.endsAt)
    const sendable = view.usable ? await sendableAudits(context, view, chain, reports) : null
    // While the channel does not work, nothing says what became of the DIFF.
    const maySend = (hash: string) => !sendable || sendable.isSent(hash) || sendable.audits.some((audit) => audit.evidenceHash === hash)
    const open = new Set<SignedServiceAudit>(withoutUnsentDiffs(
      (await openAudits(chain, held.map(({ audit }) => audit), from)).filter((audit) => !isThirdOpinion(audit, reports) && !isLapsed(audit)), maySend,
    ))
    await dropHeld(context, ({ audit }) => isOfKind(audit) && (events.has(audit.evidenceHash) || (!isSending && !open.has(audit))))
  }

  async function hold(context: ExchangeContext): Promise<void> {
    await takeTurns(context)
    // Answers first: the rest of their model is then prepared without them.
    const { runId, items, answers, left } = await itemsToShare(context)
    if (answers.length === 0) return holdAndReport(context, runId, items, left)
    const answeredAt = await context.now()
    context.own.answers.push(...answers.map((answer) => ({ ...answer, answeredAt })))
    await context.share()
    const again = await itemsToShare(context)
    await holdAndReport(context, again.runId, again.items, again.left)
  }

  /** `holdItems`, and lists the models with something left to submit for the health snapshot. */
  async function holdAndReport(context: ExchangeContext, runId: string, items: readonly Item[], left: string[] | null): Promise<void> {
    try {
      await holdItems(context, runId, items)
    } finally {
      if (left) {
        const held = new Set(heldAudits(context).map(({ audit }) => audit.evidenceHash))
        context.unsubmitted.push([...left, ...items.filter(({ audit }) => !held.has(normalized(audit.evidenceHash))).map(({ audit }) => audit.model)])
      }
    }
  }

  /**
   * Tells the others which confirmations this auditor is asked for, so that it keeps them (`TakenTurn`). A turn that is over
   * stays listed while the report waits, or this auditor could be asked again instead of the next one.
   */
  async function takeTurns(context: ExchangeContext): Promise<void> {
    const { own } = context
    const { pending } = await reportsOf(context, await context.view())
    const now = await context.now()
    const confirming = [
      ...own.confirming.filter((turn) => turn.kind !== kind),
      ...pending.flatMap(({ modelHash, agentId, serviceHash, mine, turnSince }) => {
        if (mine) return [{ kind, modelHash: normalized(modelHash), agentId: String(agentId), serviceHash: normalized(serviceHash), since: turnSince ?? now }]
        const key = reportKey(agentId, serviceHash, modelHash)
        return own.confirming.filter((turn) => turn.kind === kind && reportKey(BigInt(turn.agentId), turn.serviceHash, turn.modelHash) === key)
      }),
    ]
    if (JSON.stringify(confirming) === JSON.stringify(own.confirming)) return
    own.confirming = confirming
    await context.share()
  }

  /** This auditor's finished audits as they can go out now, of the models no run is working on; `only` of one model. */
  async function preparedItems(context: ExchangeContext, only?: string): Promise<{
    runId: string; items: Item[]; undecided: SubmitV2Result['dropped']; channel: ChannelView | null
    /** Models with a result that is held back; null when nothing was looked at. */
    heldModels: string[] | null
  }> {
    const { suite, evidenceDir, testTiming, window, auditor: address } = context
    // A second look at one model says nothing about the others.
    const health = only ? undefined : context.health
    const none = { runId: '', items: [], undecided: [], channel: null, heldModels: null }
    const working = await context.workingModels()
    if (!working) return none
    const { submission } = await prepareV2Submission({ suite, evidenceDir, testTiming, report: health?.report })
    if (health) health.report.exchange = { workingModels: working }
    if (!submission) return { ...none, heldModels: [] }
    refuseShortenedRuns(submission.manifest, context)
    const channel = await context.view()
    const others = only ? submission.manifest.modelOrder.map((model) => model.toLowerCase()).filter((model) => model !== only.toLowerCase()) : []
    const { items, undecided, heldModels } = await prepareV2Audits(
      kind, { ...context, address, dryRun: false, channel, health }, { window, submission }, new Set([...working, ...others]),
      new Set(context.billingWithDiff.map(({ item }) => normalized(item.audit.evidenceHash))),
    )
    return { runId: submission.manifest.runId, items, undecided, channel, heldModels }
  }

  /**
   * Those of them that go to the other auditors first, an answer for each confirmation that is never sent, and the models
   * with something else left to send, null when nothing was looked at.
   */
  async function itemsToShare(context: ExchangeContext): Promise<{
    runId: string; items: Item[]; answers: Array<Omit<ServiceAnswer, 'answeredAt'>>; left: string[] | null
  }> {
    const { runId, items, undecided, channel, heldModels } = await preparedItems(context)
    const { shared } = await splitForChannel(items, channel, context.window.endsAt, context.suite)
    // A newer result on a seller of a signed audit waits until that audit is sent, so the older one never follows it.
    const signed = new Set(heldAudits(context).flatMap(({ audit }) => audit.serviceResults.map((row) => `${audit.modelHash}:${resultTimeKey(BigInt(row.agentId), row.serviceHash)}`)))
    const isSigned = ({ audit, results }: Item) => results.some((row) => signed.has(`${normalized(audit.modelHash)}:${resultTimeKey(row.agentId, row.serviceHash)}`))
    const toShare = shared.filter((item) => !isSigned(item))
    return {
      runId, items: toShare,
      left: heldModels && [...heldModels, ...items.filter((item) => !toShare.includes(item)).map(({ audit }) => audit.model)],
      answers: undecided.flatMap(({ model, agentId, serviceHash, leavesOpen }) => (leavesOpen && answersChannel({ confirmation: leavesOpen }) ? [{
        kind, modelHash: normalized(modelHash(model)), agentId: String(agentId), serviceHash: normalized(serviceHash),
        to: getAddress(leavesOpen.auditor), verdict: VERIFIER_VERDICT.UNDETERMINED, checks: 0,
      }] : [])),
    }
  }

  /** The channel's audits that this one answers with an UNDETERMINED (`undecidedOn`). */
  function undecidedAnswers({ audit, results }: Item): { undecidedOn?: string[] } {
    const undecided = new Set(results.filter((row) => row.verdict === VERIFIER_VERDICT.UNDETERMINED).map((row) => resultTimeKey(row.agentId, row.serviceHash)))
    const hashes = audit.evidence.results.flatMap((row) => (
      undecided.has(resultTimeKey(BigInt(row.agentId), row.serviceHash)) && answersChannel(row) ? [normalized(row.confirmation!.evidenceHash)] : []
    ))
    return hashes.length > 0 ? { undecidedOn: [...new Set(hashes)] } : {}
  }

  async function holdItems(context: ExchangeContext, runId: string, items: readonly Item[]): Promise<void> {
    const all = items.map((item): AuditToHold => ({ item, sign: () => signItem(context, runId, item), checkAgain: () => checkAgain(context, item) }))
    const modelOf = ({ item }: AuditToHold) => normalized(item.audit.modelHash)
    // A FAULT is an audit apart from the ones that show the DIFFs, but all of them wait for the model audits.
    const withDiff = new Set(all.filter(({ item }) => item.unsharedDiffs).map(modelOf))
    const ready = all.filter((entry) => !withDiff.has(modelOf(entry)))
    // Each audit by itself, except where a billing audit waits: its model is shared as a whole.
    const together = new Set(context.billingWithDiff.map(modelOf))
    const groups = [
      ...[...together].map((model) => [...ready, ...context.billingWithDiff].filter((entry) => modelOf(entry) === model)),
      ...ready.filter((entry) => !together.has(modelOf(entry))).map((entry) => [entry]),
    ]
    const failures: string[] = []
    const errors: SubmitStageError[] = []
    for (const group of groups) {
      if (context.signal?.aborted) break
      const keys = [...new Set(group.map(({ item }) => item.audit.key))].join(', ')
      const carried = new Set(group.filter(({ item }) => auditKind(item) === kind)
        .flatMap(({ item }) => item.results.map((row) => resultTimeKey(row.agentId, row.serviceHash))))
      if (group.some(({ item }) => [...item.unsharedDiffs ?? []].some((seller) => !carried.has(seller)))) {
        console.log(chalk.cyan(`${keys}: not shared yet: the billing evidence shows a DIFF whose model audit can't be shared now`))
        continue
      }
      try {
        await holdTogether(context, group)
      } catch (error) {
        if (error instanceof OvertakenError) console.log(chalk.dim(`${keys}: ${error.message}`))
        else {
          failures.push(`${keys}: ${asError(error).message}`)
          errors.push(...stageErrorsOf(error, group[0]!.item.audit.model))
        }
      }
    }
    context.billingWithDiff.push(...all.filter((entry) => withDiff.has(modelOf(entry))))
    if (failures.length > 0) throw new ExchangeFailure(failures.join('; '), errors)
  }

  /** Signs the audits, then holds and shares them at once; none of them when one fails or a stop comes in between. */
  async function holdTogether(context: ExchangeContext, group: readonly AuditToHold[]): Promise<void> {
    const signed: HeldAudit[] = []
    try {
      for (const { sign } of group) {
        // The uploads take minutes, and the others must go on hearing from this auditor.
        if (signed.length > 0) await context.share()
        if (context.signal?.aborted) return
        signed.push(await sign())
      }
      // The uploads after an audit's own may have taken long too.
      if (group.length > 1) for (const { checkAgain } of group) await checkAgain()
      context.own.audits.push(...signed)
      await context.save()
    } finally {
      await removePackages(context.own, signed)
    }
    for (const { key } of signed) console.log(chalk.cyan(`${key}: signed; the other auditors get it before it is submitted`))
    await context.share()
  }

  /**
   * Throws when an audit can't be shared any more. The uploads take a while, and the others go on meanwhile. That its model
   * goes to the others stays decided: the part with the DIFF may be with them already.
   */
  async function checkAgain(context: ExchangeContext, { audit }: Item): Promise<void> {
    const { items } = await preparedItems(context, audit.model)
    if (!items.some((item) => item.audit.evidenceHash === audit.evidenceHash)) {
      throw new OvertakenError('not shared: meanwhile a run took the model up again, or its results or the other auditors\' findings changed')
    }
  }

  /**
   * Signs an audit. Its evidence is uploaded encrypted, for whoever sends the audit; its questions retire now, since the
   * evidence is published at a time this auditor may not choose.
   */
  async function signItem(context: ExchangeContext, runId: string, item: Item): Promise<HeldAudit> {
    const { audit, results } = item
    const { suite, signer, target, evidenceDir, ownDirectory } = context
    const domain = await spec.client(suite).signingDomain()
    const earlier = context.unshared.find((held) => held.audit.evidenceHash === normalized(audit.evidenceHash) && isSignedByAuditor(domain, held.audit))
    if (earlier) {
      await checkAgain(context, item)
      return earlier
    }
    await writeModelAuditEvidence(audit)
    const packed = target ? packEvidence(await packageAudit(evidenceDir, runId, audit)) : null
    const packagePath = packed ? join(ownDirectory, `${normalized(audit.evidenceHash)}.json.gz`) : null
    const shared = packed && target ? await (async () => {
      const { file, key, hash } = encryptEvidence(packed)
      const { uri } = await inStage('publish', () => upload(encryptedPublication(file, hash), target))
      return { uri: `${uri}/${EVIDENCE_FILE_NAME}`, key, hash }
    })() : null
    await checkAgain(context, item)
    await retireQuestions(context, runId, audit)
    const signed = await spec.sign(signer, domain, {
      expectedEpoch: audit.expectedEpoch, modelHash: audit.modelHash, evidenceHash: audit.evidenceHash, results,
    })
    const { raisedFlags } = chainReports(context)
    const signedAudit = SignedAuditSchema.parse({
      ...signed, kind, epoch: Number(signed.epoch), finishedAt: await context.now(),
      serviceResults: signed.serviceResults.map((row) => ({
        ...row, agentId: String(row.agentId),
        ...(row.verdict === VERIFIER_VERDICT.DIFF ? { raised: raisedByTest(audit.readings![resultTimeKey(BigInt(row.agentId), row.serviceHash)]!, raisedFlags) } : {}),
      })),
      ...(shared ? { evidence: shared } : {}),
      ...undecidedAnswers(item),
    })
    if (!isSignedByAuditor(domain, signedAudit)) throw new Error('its signature is not valid, so no other auditor could send it')
    if (packed) await writeBytesAtomic(packagePath!, packed, 0o600)
    return {
      audit: signedAudit, shared: false,
      model: audit.model, key: audit.key, runId, evidencePath: audit.evidencePath,
      ...(audit.auditedAt ? { auditedAt: audit.auditedAt } : {}),
      packagePath,
    }
  }

  /** Checked before an audit is shared: the contract checks it only once another auditor sends the audit. */
  function isSignedByAuditor(domain: TypedDataDomain, audit: SignedAudit): boolean {
    if (!isOfKind(audit)) return false
    try {
      return recoverAddress(spec.hash(domain, audit), audit.signature) === getAddress(audit.auditor)
    } catch {
      return false
    }
  }

  async function send(context: ExchangeContext): Promise<void> {
    const failures: string[] = []
    const errors: SubmitStageError[] = []
    // One at a time, on state read again for each: an upload takes minutes.
    const tried = new Set<string>()
    while (!context.signal?.aborted) {
      const bundle = (await readyBundles(context, await context.view())).find(({ audits }) => !tried.has(audits[0]!.modelHash))
      if (!bundle) break
      tried.add(bundle.audits[0]!.modelHash)
      const halted = await pendingTransactionReason(context.suite, context.auditor, undefined, context.health.report)
      if (halted) throw new ExchangeFailure([...failures, halted].join('; '), errors)
      try {
        await sendBundle(context, bundle)
      } catch (error) {
        if (error instanceof OvertakenError) console.log(chalk.dim(error.message))
        else {
          failures.push(asError(error).message)
          errors.push(...stageErrorsOf(error))
        }
      }
    }
    await settle(context)
    if (failures.length > 0) throw new ExchangeFailure(failures.join('; '), errors)
  }

  /** Every report of the epoch on this contract, or on that of `chain`, the channel's (`view`) included. */
  async function reportsOf(context: ExchangeContext, view: ChannelView, chain = chainReports(context)): Promise<ModuleReports> {
    const { window } = context
    return readModuleReports(withChannelReports(chain, view.reports, window), {
      epoch: window.epoch, epochStartedAt: window.startedAt, now: await context.now(), auditor: context.auditor,
      auditedModels: configuredVerifierModels(context.config.verifier), timing: context.testTiming,
    })
  }

  /**
   * The channel's audits on the contract of `chain` that may go out. Third opinions, lapsed audits and those of an auditor
   * that lost its role never do, and nothing waits for them.
   */
  async function sendableAudits(
    context: ExchangeContext, view: ChannelView, chain: V2ReportSource, reports: ModuleReports,
  ): Promise<{ audits: SignedServiceAudit[]; isSent: (evidenceHash: string) => boolean }> {
    const { window } = context
    const from = await epochStartBlock(context, chain)
    const now = await context.now()
    const audits = (await openAudits(chain, view.reports.audits.filter((audit) => audit.kind === auditKind(chain)), from)).filter((audit) => (
      audit.epoch === Number(window.epoch) && reports.auditors.includes(audit.auditor)
      && !hasLapsed(audit, now, window.endsAt) && !isThirdOpinion(audit, reports)
    ))
    const onChain = new Set((await chain.queryModelAudits({}, from)).map((event) => normalized(event.evidenceHash)))
    return { audits, isSent: (hash) => onChain.has(hash) }
  }

  /** This contract's part of the bundles that this auditor may send now. A model waits for the answers on both contracts. */
  async function readyBundles(context: ExchangeContext, view: ChannelView): Promise<Bundle[]> {
    const { suite, window, auditor } = context
    await suite.refreshAuditorRegistry?.()
    if (await suite.registry.currentEpoch() !== window.epoch) throw new Error('the epoch is over')
    const now = await context.now()
    const audits: SignedServiceAudit[] = []
    const reports: Partial<Record<ServiceAuditKind, ModuleReports>> = {}
    let online: string[] = []
    for (const chain of await attachedSources(context)) {
      if (!view.reports.audits.some((audit) => audit.kind === auditKind(chain))) continue
      const read = await reportsOf(context, view, chain)
      reports[auditKind(chain)] = read
      if (auditKind(chain) === kind) online = read.auditors.filter((entry) => isOnline(view.reports.lastPostAt.get(entry), now))
      const sendable = await sendableAudits(context, view, chain, read)
      audits.push(...withoutUnsentDiffs(sendable.audits, sendable.isSent))
    }
    return auditsToSend(audits, reports, now, window.endsAt)
      .filter((bundle) => mayAuditorSend(bundle, auditor, online, now))
      .map((bundle) => ({ ...bundle, audits: bundle.audits.filter(isOfKind) }))
      .filter((bundle) => bundle.audits.length > 0)
  }

  /** Sends the audits of a bundle in one transaction. Once the first one is overdue, those that can't be sent hold up no other. */
  async function sendBundle(context: ExchangeContext, bundle: Bundle): Promise<void> {
    const { suite, auditor } = context
    const failed = new Map<string, string>()
    const errors: SubmitStageError[] = []
    const fail = (audit: Audit, reason: string, error: unknown = new Error(reason)) => {
      failed.set(audit.evidenceHash, `${audit.modelHash} of ${audit.auditor}: ${reason}`)
      // Another auditor's audit that cannot go out is nothing this one's operator can fix.
      if (audit.auditor === auditor) errors.push({ stage: 'held', error })
    }
    const reasons = () => [...failed.values()].join('; ')
    const isBlocked = async () => failed.size === bundle.audits.length
      || (failed.size > 0 && await context.now() < overdueAt(bundle.audits[0]!, context.window.endsAt))
    for (const audit of bundle.audits) {
      const reason = await refusal(context, audit)
      if (reason) fail(audit, reason)
    }
    // Signed audits never change: this auditor's own are prepared again from their results.
    const refused = bundle.audits.filter((audit) => audit.auditor === auditor && failed.has(audit.evidenceHash)).map(({ evidenceHash }) => evidenceHash)
    await dropHeld(context, ({ audit }) => isOfKind(audit) && refused.includes(audit.evidenceHash))
    if (refused.length > 0 || await isBlocked()) throw new ExchangeFailure(`not sent: ${reasons()}`, errors)
    // All evidence is at hand before any of it is published.
    const evidence = new Map<string, PreparedVerificationPublication | null>()
    for (const audit of bundle.audits) {
      if (failed.has(audit.evidenceHash)) continue
      try {
        evidence.set(audit.evidenceHash, await evidenceOf(context, audit))
      } catch (error) {
        fail(audit, asError(error).message, error)
      }
    }
    const ready = bundle.audits.filter(({ evidenceHash }) => !failed.has(evidenceHash))
    const sendable = withoutUnsentDiffs(ready, (hash) => !bundle.audits.some((audit) => audit.evidenceHash === hash))
    for (const audit of ready.filter((entry) => !sendable.includes(entry))) {
      fail(audit, `the ${verdictLabel(kind, 'DIFF')} it answers is not sent`)
      evidence.delete(audit.evidenceHash)
    }
    if (await isBlocked()) throw new ExchangeFailure(`not sent: ${reasons()}`, errors)
    if (failed.size > 0) console.warn(chalk.yellow(`Sending the overdue audits without ${reasons()}`))

    const links = new Map<string, string>()
    for (const [hash, packaged] of evidence) {
      links.set(hash, packaged ? (await inStage('publish', () => upload(packaged, context.target!))).uri : '')
      await context.share()
    }
    // Whether the same audits are still the ones to send is read last, after the uploads.
    const hashes = ({ audits }: Bundle) => audits.map((audit) => audit.evidenceHash).join()
    const current = await readyBundles(context, await context.view())
    if (!current.some((entry) => hashes(entry) === hashes(bundle))) throw new OvertakenError('not sent: the audits to send changed meanwhile')
    const sent = bundle.audits.filter(({ evidenceHash }) => links.has(evidenceHash))
    for (const batch of signedAuditBatches(sent.map((audit) => submissionOf(context, audit, links.get(audit.evidenceHash)!)))) {
      const { hash } = await inStage('transaction', async () => {
        await spec.client(suite).simulateSubmit(auditor, batch)
        return sendWithBalance(context.health, suite, auditor, () => spec.submit(suite, context.signer, batch))
      })
      context.health.report.sent = true
      console.log(chalk.green(`Submitted ${batch.length} audit(s) of ${new Set(batch.map((audit) => audit.auditor)).size} auditor(s) (${hash})`))
    }
  }

  /** The audit as this auditor sends it: its own goes without the signature, which the contract does not read. */
  function submissionOf({ auditor }: ExchangeContext, audit: Audit, evidenceUri: string): Submission<K> {
    return { ...audit, evidenceUri, signature: audit.auditor === auditor ? '0x' : audit.signature }
  }

  /** Why the contract, or the record, takes this audit no longer; null when it does. Throws when that can't be read. */
  async function refusal(context: ExchangeContext, audit: Audit): Promise<string | null> {
    const { suite, auditor, window } = context
    const client = spec.client(suite)
    for (const { agentId, serviceHash, verdict } of audit.serviceResults) {
      if (verdict !== VERIFIER_VERDICT.SAME) continue
      const live = await client.serviceStatus(BigInt(agentId), serviceHash)
      if (live.verdict === VERIFIER_VERDICT.DIFF && window.epoch < live.validUntilEpoch && Number(live.updatedAt) > audit.finishedAt) {
        return `a ${verdictLabel(kind, 'DIFF')} on agent ${agentId} was recorded after it was signed, which its ${verdictLabel(kind, 'SAME')} would clear`
      }
    }
    try {
      await client.simulateSubmit(auditor, [submissionOf(context, audit, PLACEHOLDER_URI)])
      return null
    } catch (error) {
      if (!isError(error, 'CALL_EXCEPTION') && !client.errorName(error)) throw error
      return revertReason(error, (entry) => client.errorName(entry))
    }
  }

  /** The evidence of an audit about to be sent, from this machine or its auditor's encrypted file; null when it is not published. */
  async function evidenceOf(context: ExchangeContext, audit: Audit): Promise<PreparedVerificationPublication | null> {
    const held = heldAudits(context).find((entry) => entry.audit.evidenceHash === audit.evidenceHash)
    if (!context.target || (!held?.packagePath && !audit.evidence)) {
      if (audit.serviceResults.some((row) => row.verdict === VERIFIER_VERDICT.DIFF)) throw new Error(`a ${verdictLabel(kind, 'DIFF')} goes out only with its evidence published`)
      return null
    }
    if (held?.packagePath) {
      try {
        return unpackEvidence(await readFile(held.packagePath), audit.evidenceHash)
      } catch (error) {
        if (!audit.evidence) throw error
        console.warn(chalk.yellow(`${held.key}: its evidence on this machine is damaged (${held.packagePath}: ${asError(error).message}); its encrypted upload is used`))
      }
    }
    return unpackEvidence(await fetchEvidence(context, audit.evidence!), audit.evidenceHash)
  }
}

/** Both contracts' reports on-chain, without the billing audits' while the owner has them in no registry slot. */
async function attachedSources({ suite, window, dataDir }: ExchangeContext): Promise<V2ReportSource[]> {
  const sources = v2ConfiguredSources(suite, window.epoch, { dataDir })
  return sources.length === 1 || await suite.integrityAttached() ? sources : sources.slice(0, 1)
}

function epochStartBlock(context: ExchangeContext, chain: V2ReportSource): Promise<number> {
  return chain.firstBlockAtOrAfter(context.window.startedAt, chain.deploymentBlock ?? 0)
}

/** Retires the audit's question set, while no run can be asking from it. */
async function retireQuestions(context: ExchangeContext, runId: string, audit: PreparedItem['audit']): Promise<void> {
  const lock = await acquirePidFileLock(verifierRunLockPath(context.evidenceDir), {
    heldMessage: 'a `verifier exchange` is sharing an audit; run again in a moment',
  }).catch((error: unknown) => {
    if (error instanceof LockHeldError) return null
    throw error
  })
  try {
    if (!lock) {
      const working = await context.workingModels()
      if (!working || working.has(audit.model.toLowerCase())) throw new OvertakenError('not shared: a run works on this model')
    }
    await retireEpochQuestionSet({
      banksDir: context.banksDir, model: audit.model, epoch: String(context.window.epoch), runId, published: publishedQuestions(audit),
    })
  } finally {
    await lock?.release()
  }
}

/** Has the shape of a link: an audit is simulated before its evidence becomes public. */
const PLACEHOLDER_URI = `ipfs://b${'a'.repeat(58)}`

/**
 * Three gateways that do not answer take 15 minutes for each evidence, so after the last failed download the exchanges have
 * this long for everything else. An audit is thus tried a few times before it lapses.
 */
const FETCH_AGAIN_SECONDS = LAPSE_SECONDS / 4

async function fetchEvidence(context: ExchangeContext, evidence: EvidenceFile): Promise<Buffer> {
  const { own } = context
  const { uri } = evidence
  if (own.unfetched[uri] !== undefined && await context.now() < Math.max(...Object.values(own.unfetched)) + FETCH_AGAIN_SECONDS) {
    throw new Error(`${uri} could not be fetched; tried again ${FETCH_AGAIN_SECONDS / 60} minutes after the last failed download`)
  }
  try {
    const bytes = await fetchIpfsBytes(uri.slice('ipfs://'.length), {
      timeoutMs: 5 * 60_000, ipfsGateway: context.ipfsGateway,
    })
    const packed = decryptEvidence(Buffer.from(bytes), evidence)
    delete own.unfetched[uri]
    return packed
  } catch (error) {
    own.unfetched[uri] = await context.now()
    throw error
  } finally {
    await context.share()
  }
}
