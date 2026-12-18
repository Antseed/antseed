import { join } from 'node:path'
import { acquirePidFileLock, LockHeldError, type FileLock } from '../../../verifier/atomic-files.js'
import { createInterface } from 'node:readline/promises'
import chalk from 'chalk'
import pkg from '../../../../package.json' with { type: 'json' }
import { requireCurrentVerifier } from '../../../verifier/release-check.js'
import type { Command } from 'commander'
import { getAddress, type Provider } from 'ethers'
import { ReceiptWaitTimeoutError } from '@antseed/node/payments'
import { loadConfig } from '../../../config/loader.js'
import {
  canonicalEvidenceBytes,
  modelAuditUpstreams,
  type AuditPublicationV1,
  type ModelAuditLedgerEntryV1,
  type ModelAuditLedgerV1,
  type PreparedModelAudit,
} from '../../../verifier/model-audit.js'
import type { VerifierRunManifestV1 } from '../../../verifier/audit-artifacts.js'
import { prepareAuditPublication, publishVerificationToPinata } from '../../../verifier/ipfs-publication.js'
import { publishVerificationToDirectory, testPublicationFor } from '../../../verifier/test-publication.js'
import type { TestTimingConfig } from '../../../verifier/test-timing.js'
import { verifierTestTiming } from './run.js'

/** Where `submit` publishes a model audit's evidence: Pinata (public IPFS), or this machine for a dry run on a fork. */
export type PublicationTarget = { kind: 'pinata'; jwt: string } | { kind: 'local-test'; directory: string }
import { retireEpochQuestionSet } from '../../../verifier/probe-bank.js'
import { asError, normalized } from '../../../verifier/utils.js'
import { requireCryptoConfig, requireVerificationSuite } from '../../payment-utils.js'
import { submitV2 } from './submit-v2.js'
import { resolveAuditorSigner } from './auditor-identity.js'
import { heldForConfirmationRecheck, loadEpochState, writeEpochSubmissionManifest } from '../../../verifier/epoch-plan.js'
import { markUnsentReported, unsentEpochRuns, unsentEpochRunsMessage } from '../../../verifier/epoch-submission-record.js'
import { getGlobalOptions } from '../types.js'
import { verifierVerdict } from '@antseed/node/payments'

interface SubmitOptions {
  runId?: string
  publishIpfs?: boolean
  dryRun?: boolean
  auditor?: string
  yes?: boolean
  rpcUrl?: string
  keystore?: string
  skipVersionCheck?: boolean
}

/**
 * What `submit` prints when a model's transaction did not go through. A timeout is the RPC not
 * answering in time (often the gas estimate), and the transaction may or may not have been sent:
 * the next `submit` looks for it on-chain first (`SendLoopDeps.findSubmission`) and sends it only when it is not
 * there, so nothing is lost and nothing is sent twice.
 */
export function describeSubmissionFailure(error: unknown): string {
  const message = asError(error).message
  if (error instanceof ReceiptWaitTimeoutError) {
    return `sent (${error.hashes.at(-1)}) but not mined within ${Math.round(error.waitedMs / 60_000)} min. `
      + 'Nothing is sent again while it is pending: the next `antseed verifier submit` or watch tick waits for it, and records it once it is mined. '
      + 'If it stays pending, the network is congested or the RPC dropped it.'
  }
  const timedOut = (error as { code?: unknown } | null)?.code === 'TIMEOUT' || /\btime(d)? ?out\b/i.test(message)
  if (!timedOut) return `submission failed (continuing): ${message}. The next \`antseed verifier submit\` or watch tick tries again.`
  return 'not confirmed: the RPC did not answer in time, so it is unknown whether the transaction was sent. '
    + 'Nothing is lost: the next `antseed verifier submit` or watch tick checks the chain first and sends it only if it is not there. '
    + `If this repeats, use a faster RPC (\`--rpc-url\` or payments.crypto.rpcUrl). (${message})`
}

/** An epoch on the chain's clock, in unix seconds. */
export interface EpochWindow {
  epoch: bigint
  startedAt: number
  endsAt: number
}

/**
 * A run can only be submitted in the on-chain epoch it was audited in: the contract rejects any
 * other `expectedEpoch`, and credits are counted per epoch.
 */
export function validateRunEpoch(manifest: VerifierRunManifestV1, window: EpochWindow): void {
  if (manifest.epochSource !== 'onchain') {
    throw new Error(`run ${manifest.runId} used the ${manifest.epochSource} epoch fallback; only runs on an on-chain epoch can be submitted`)
  }
  if (!/^\d+$/.test(manifest.epoch) || BigInt(manifest.epoch) !== window.epoch) {
    throw new Error(`run ${manifest.runId} belongs to epoch ${manifest.epoch}; the current on-chain epoch is ${window.epoch}`)
  }
  const startedAt = Date.parse(manifest.startedAt)
  const completedAt = Date.parse(manifest.completedAt)
  if (!Number.isFinite(startedAt) || !Number.isFinite(completedAt)
    || startedAt < window.startedAt * 1_000 || completedAt > window.endsAt * 1_000) {
    throw new Error(`run ${manifest.runId} timestamps fall outside on-chain epoch ${window.epoch}`)
  }
}

export function registerVerifierSubmitCommand(verifierCmd: Command): void {
  verifierCmd
    .command('submit')
    .description('Submit one audit per model and audit contract for the current epoch, merging every run of the epoch (approved auditors only)')
    .option('--run-id <run-id>', 'submit only this completed run instead of the whole epoch')
    .option('--no-publish-ipfs', 'do not publish the audit evidence to IPFS (by default each model audit\'s public evidence is pinned to Pinata and its ipfs:// URI recorded; needs PINATA_JWT)')
    .option('--dry-run', 'preview the audits without publishing or broadcasting')
    .option('--auditor <address>', 'with --dry-run: auditor address the audits are previewed for, so no signer is needed')
    .option('--yes', 'submit without an interactive confirmation prompt')
    .option('--rpc-url <url>', 'Base JSON-RPC URL override')
    .option('--keystore <path>', 'sign with this encrypted JSON keystore (e.g. a Foundry keystore) instead of verifier.keystore or the data-dir identity; the password is asked on the terminal')
    .option('--skip-version-check', 'submit even if the latest release audits differently from this CLI, or the check cannot be made')
    .action(async (options: SubmitOptions, command: Command) => {
      const globalOptions = getGlobalOptions(command)
      const config = await loadConfig(globalOptions.config)
      // Audits from a CLI that audits differently from the latest release are not submitted.
      await requireCurrentVerifier({
        command: 'submit',
        currentVersion: pkg.version,
        skip: options.skipVersionCheck === true,
        strictWhenUnavailable: !options.dryRun,
        warn: (text) => console.warn(chalk.yellow(text)),
      })
      // A dry run on a local fork may wait less than the rules (`verifier.testTiming`, refused off a local RPC), before the submit lock.
      const rpcOverride = options.rpcUrl ? String(options.rpcUrl) : undefined
      const testTiming = verifierTestTiming(config, rpcOverride)
      const evidenceDir = config.verifier?.evidenceDir ?? join(globalOptions.dataDir, 'verifier', 'evidence')
      const banksDir = config.verifier?.banksDir ?? join(globalOptions.dataDir, 'verifier', 'banks')
      // One submit per data dir at a time: the ledger is read once and rewritten after every model, so a
      // submit by hand next to `verifier watch`'s would lose updates and could send a model twice.
      if (!options.dryRun) {
        const lock = await acquireSubmitLock(evidenceDir)
        if (!lock) {
          console.warn(chalk.yellow(
            'Another `verifier submit` is running on this data dir, so this one sends nothing. '
            + 'The next `antseed verifier submit` or watch tick tries again.',
          ))
          process.exitCode = 1
          return
        }
        process.once('exit', () => lock.releaseSync())
      }
      const overrides = rpcOverride ? { rpcUrl: rpcOverride } : {}
      const suite = requireVerificationSuite(config, overrides)
      // A dry run sends nothing and signs nothing, so it may preview for an address without its signer.
      if (options.auditor && !options.dryRun) throw new Error('--auditor is only valid with --dry-run')
      const { wallet: signer, address } = options.auditor
        ? { wallet: null, address: getAddress(options.auditor) }
        : await resolveAuditorSigner({ config: config.verifier, dataDir: globalOptions.dataDir, keystoreFlag: options.keystore })
      // A dry run on a local fork publishes on this machine instead (`verifier.testPublication`, refused off a local RPC).
      const testPublication = config.verifier?.testPublication
        ? testPublicationFor(config.verifier.testPublication, requireCryptoConfig(config, overrides).rpcUrl)
        : null
      const publishIpfs = options.publishIpfs !== false
      const pinataJwt = publishIpfs && !testPublication ? process.env['PINATA_JWT']?.trim() : undefined
      if (publishIpfs && !testPublication && !pinataJwt && !options.dryRun) {
        throw new Error('PINATA_JWT is required to publish the audit evidence to IPFS; set it, or pass --no-publish-ipfs to submit without publishing')
      }
      const target: PublicationTarget | null = !publishIpfs
        ? null
        : testPublication ? { kind: 'local-test', directory: testPublication.directory } : { kind: 'pinata', jwt: pinataJwt ?? '' }
      const outcome = await submitV2({
        config, suite, evidenceDir, banksDir, address, signer, testTiming, target,
        ...(rpcOverride ? { rpcUrl: rpcOverride } : {}),
        ...(testPublication ? { testGatewayUrl: testPublication.gatewayUrl } : {}),
        dryRun: options.dryRun === true,
        ...(options.runId ? { runId: options.runId } : {}),
        ...(!options.dryRun && !options.yes ? { confirm: confirmSubmission } : {}),
      })
      console.log(chalk.bold('Audit submission summary'))
      console.log(`  Auditor: ${address}`)
      const tallies = [
        ...(outcome.tally ? [['KBF V2', outcome.tally] as const] : []), ...outcome.billing.map((tally) => ['Billing', tally] as const),
      ]
      for (const [label, tally] of tallies) {
        console.log(`  ${label}: submitted: ${tally.submitted}; recovered: ${tally.recovered}; failed: ${tally.failed}; held: ${tally.held + tally.heldForRun}`)
      }
      console.log(`  Results left out: ${outcome.dropped.length}`)
      if (tallies.some(([, tally]) => tally.failed > 0 || tally.rerun > 0)) process.exitCode = 1
    })
}

/**
 * The whole current epoch as one submission: for each model and seller, the latest result of any
 * run this epoch (see `writeEpochSubmissionManifest`).
 */
export async function epochSubmissionManifest(
  evidenceDir: string, epoch: bigint, testTiming: TestTimingConfig | null,
): Promise<{ manifest: VerifierRunManifestV1; runIds: string[]; held: string[] } | null> {
  const state = await loadEpochState(evidenceDir, epoch.toString(), testTiming)
  if (state.manifests.length === 0) return null
  const manifest = await writeEpochSubmissionManifest(evidenceDir, state)
  console.log(chalk.dim(
    `Epoch ${epoch}: merging ${state.manifests.length} run(s) (${state.manifests.map((run) => run.runId.slice(0, 10)).join(', ')}); `
    + 'the latest result per model and seller is submitted.',
  ))
  // A DIFF confirmation that ended UNDETERMINED is held for its re-check (`heldForConfirmationRecheck`), not submitted yet.
  const held = [...state.cells.values()]
    .filter((cell) => heldForConfirmationRecheck(cell))
    .map((cell) => `${cell.model} ${cell.peerId.slice(0, 12)}: confirmation held for its re-check`)
  return { manifest, runIds: state.manifests.map((run) => run.runId), held }
}

/** `<evidence>/.submit.lock`, or null while another live submit holds it (a dead one's lock is taken over). */
export async function acquireSubmitLock(evidenceDir: string): Promise<FileLock | null> {
  try {
    return await acquirePidFileLock(join(evidenceDir, '.submit.lock'))
  } catch (error) {
    if (error instanceof LockHeldError) return null
    throw error
  }
}

/**
 * Says once, in the first submit of an epoch, when the previous epoch ended with runs no submit covered
 * (`epoch-submission-record.ts`): their results can no longer be sent. Never fails a submit.
 */
export async function warnUnsentPreviousEpoch(
  evidenceDir: string, currentEpoch: bigint,
  warn: (text: string) => void = (text) => console.warn(chalk.yellow(text)),
): Promise<void> {
  if (currentEpoch === 0n) return
  const previous = (currentEpoch - 1n).toString()
  try {
    const unsent = await unsentEpochRuns(evidenceDir, previous)
    if (!unsent) return
    warn(unsentEpochRunsMessage(unsent))
    await markUnsentReported(evidenceDir, previous)
  } catch {
    // Only a warning: an unreadable record must not stop this epoch's submit.
  }
}

/**
 * Transactions from `address` that the RPC knows of but that are not mined yet: the pending nonce
 * ahead of the latest one. Read twice a few seconds apart, so a load-balanced RPC whose nodes lag a
 * block behind each other does not report a just-mined transaction as pending. Null when unreadable:
 * the caller sends nothing then, as a guard that fails open is no guard.
 */
export async function pendingTransactionCount(
  client: { provider: Pick<Provider, 'getTransactionCount'> }, address: string, settleMs = 3_000,
): Promise<number | null> {
  const read = async (): Promise<number> => {
    const [pending, latest] = await Promise.all([
      client.provider.getTransactionCount(address, 'pending'),
      client.provider.getTransactionCount(address, 'latest'),
    ])
    return Math.max(0, pending - latest)
  }
  try {
    if (await read() === 0) return 0
    await new Promise((resolve) => setTimeout(resolve, settleMs))
    return await read()
  } catch {
    return null
  }
}

/**
 * The evidence hash of an earlier attempt under this audit's key that may have been sent and is not this evidence,
 * or null. A submit that stopped after sending, or whose wait for the receipt ran out or failed, leaves its entry
 * pending or failed, and its transaction may have been mined since. Before the fresh audit is sent, a chain read
 * must show that hash is not there (`findSubmission`).
 */
export function earlierAttemptToCheck(
  previous: Pick<ModelAuditLedgerEntryV1, 'status' | 'evidenceHash'> | null,
  audit: Pick<PreparedModelAudit, 'evidenceHash'>,
): string | null {
  if (!previous || previous.status === 'submitted') return null
  return normalized(previous.evidenceHash) === normalized(audit.evidenceHash) ? null : previous.evidenceHash
}

function ledgerEntry(
  audit: PreparedModelAudit,
  evidenceUri: string,
  publication: AuditPublicationV1 | undefined,
): ModelAuditLedgerEntryV1 {
  return {
    key: audit.key,
    model: audit.model,
    modelHash: audit.modelHash,
    evidenceHash: audit.evidenceHash,
    evidencePath: audit.evidencePath,
    resultCount: audit.results.length,
    evidenceUri,
    ...(publication ? { publication } : {}),
    // Each row's audit time: a later submit compares a newer vote with the audit behind this one.
    ...(audit.auditedAt ? { auditedAt: audit.auditedAt } : {}),
    status: 'pending',
    transactionHash: null,
    blockNumber: null,
    error: null,
    lastAttemptAt: new Date().toISOString(),
  }
}

export async function publish(
  evidenceDir: string,
  banksDir: string,
  manifest: Pick<VerifierRunManifestV1, 'runId' | 'epoch'>,
  audit: PreparedModelAudit,
  target: PublicationTarget,
  /** Throws when the audit's transaction could no longer be recorded; read on the chain right before the retire. */
  assertSubmittable: () => Promise<void>,
): Promise<AuditPublicationV1> {
  // No upload while a `verifier run` of this data dir is going on: its audits may still be asking this
  // epoch's questions and its builds adding to them. The run lock is held from the retire until the
  // upload has returned, so no run starts in between either.
  let runLock: FileLock
  try {
    runLock = await acquirePidFileLock(join(evidenceDir, '.run.lock'), {
      heldMessage: 'a `verifier submit` is publishing audit evidence; run again when it has finished',
    })
  } catch (error) {
    if (error instanceof LockHeldError) throw new RunInProgressError(audit.model)
    throw error
  }
  try {
    // Once the contract's window for the epoch is over this audit's transaction can't land: nothing is retired or
    // made public for it.
    await assertSubmittable()
    const packaged = await prepareAuditPublication({
      evidenceDir,
      runId: manifest.runId,
      model: audit.key,
      evidenceHash: audit.evidenceHash,
      evidencePath: audit.evidencePath,
      evidenceBytes: canonicalEvidenceBytes(audit.evidence),
      referencePaths: audit.references.map((reference) => reference.path),
      auditEvidencePaths: audit.auditEvidencePaths,
      referenceEvidencePaths: audit.referenceEvidence.map((entry) => entry.path),
      upstreams: modelAuditUpstreams(audit),
    })
    // The upload makes its references and the bank exchange files it lists public: the questions and
    // answers of this epoch's set and pool when they are in it, so those are retired first. An upload
    // that then fails costs a rebuild, never a public set still in use.
    const { retired } = await retireEpochQuestionSet({
      banksDir, model: audit.model, epoch: manifest.epoch, runId: manifest.runId,
      published: {
        referenceIds: audit.evidence.references.map((reference) => reference.referenceId),
        exchanges: (audit.evidence.referenceEvidence ?? []).map(({ referenceId, sha256 }) => ({ referenceId, sha256 })),
      },
    })
    if (retired) {
      console.log(chalk.dim(`${audit.key}: its epoch ${manifest.epoch} questions are published with it; a later audit of ${audit.model} this epoch gets new ones`))
    }
    const published = target.kind === 'local-test'
      ? await publishVerificationToDirectory(packaged, target.directory)
      : await publishVerificationToPinata(packaged, target.jwt)
    return {
      provider: published.provider,
      evidenceHash: published.evidenceHash,
      cid: published.cid,
      uri: published.uri,
      pinSize: published.pinSize,
      totalBytes: packaged.totalBytes,
      fileCount: published.fileCount,
      publishedAt: published.publishedAt,
    }
  } finally {
    await runLock.release()
  }
}

/** Why `publish` sent nothing: a `verifier run` holds the data dir's run lock. */
export class RunInProgressError extends Error {
  constructor(model: string) {
    super(`a \`verifier run\` is in progress, so nothing of ${model} is published now; submit again when it has finished`)
    this.name = 'RunInProgressError'
  }
}

export function reusablePublication(previous: ModelAuditLedgerEntryV1 | null, evidenceHash: string): AuditPublicationV1 | undefined {
  const publication = previous?.publication
  if (!publication || normalized(publication.evidenceHash) !== normalized(evidenceHash)) return undefined
  if (!publication.cid || publication.uri !== `ipfs://${publication.cid}`) return undefined
  return publication
}

async function confirmSubmission(count: number): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error('refusing non-interactive on-chain submission without --yes')
  }
  const prompt = createInterface({ input: process.stdin, output: process.stdout })
  try {
    const answer = await prompt.question(`Submit ${count} model audit transaction(s)? [y/N] `)
    if (!['y', 'yes'].includes(answer.trim().toLowerCase())) throw new Error('submission cancelled')
  } finally {
    prompt.close()
  }
}

/** What one submit's send loop needs from outside: the chain, the files and the publisher, so it can be tested apart. */
export interface SendLoopDeps {
  /** The auditor's own audit event for this evidence on the contract, if any. */
  findSubmission: (audit: { modelHash: string; evidenceHash: string }) => Promise<{ transactionHash: string; blockNumber: number; evidenceUri?: string } | null>
  writeEvidence: (audit: PreparedModelAudit) => Promise<void>
  /** Publishes the evidence (IPFS); null when publication is off. */
  publish: ((audit: PreparedModelAudit) => Promise<AuditPublicationV1>) | null
  writeLedger: (ledger: ModelAuditLedgerV1) => Promise<void>
  /** The last read before a send (`recheckKbfV2`, `recheckBilling`): a reason not to send now, or null. */
  recheckBeforeSend: (audit: PreparedModelAudit) => Promise<string | null>
  /** Sends the audit and reads its receipt. */
  submit: (audit: PreparedModelAudit, evidenceUri: string) => Promise<{ transactionHash: string; blockNumber: number | null }>
  warn: (line: string) => void
  /** What the loop did for one audit: found it already on chain (`recovered`), or sent it (`submitted`). */
  log: (kind: 'recovered' | 'submitted', line: string) => void
  /** The command to run to send what this submit left. */
  submitAgain: string
}

/** What a send loop did, for the summary. */
export interface SendLoopTally {
  submitted: number
  recovered: number
  /** Models whose remaining results go out only with another submit. */
  rerun: number
  failed: number
  notMined: number
  deferred: number
  held: number
  heldForRun: number
  /** What this submit did not send, and why. */
  unsent: string[]
}

/**
 * Sends each prepared model audit in turn, keeping the ledger: an earlier attempt that may have been sent is looked up
 * on chain first, a DIFF goes out only with its publication, an audit already recorded is not sent again, and the last
 * read before a send can hold it. After an unmined transaction nothing more is sent. Never throws for one model.
 */
export async function sendModelAudits(
  items: ReadonlyArray<{ audit: PreparedModelAudit; previous: ModelAuditLedgerEntryV1 | null }>,
  ledger: ModelAuditLedgerV1,
  deps: SendLoopDeps,
): Promise<SendLoopTally> {
  const tally: SendLoopTally = { submitted: 0, recovered: 0, rerun: 0, failed: 0, notMined: 0, deferred: 0, held: 0, heldForRun: 0, unsent: [] }
  for (const { audit, previous } of items) {
    if (tally.notMined > 0) {
      // The nonce after an unmined transaction would not mine before it either.
      tally.deferred += 1
      tally.failed += 1
      tally.unsent.push(`${audit.key}: not sent after an unmined transaction`)
      continue
    }
    let publication = reusablePublication(previous, audit.evidenceHash)
    try {
      const earlier = earlierAttemptToCheck(previous, audit)
      if (earlier) {
        // An earlier attempt under this key sent other evidence, or may have: no transaction is pending now
        // (`pendingTransactionCount`), so it is either mined or gone. Mined, its results are on-chain and this
        // preparation may repeat them: record it, and the next submit prepares the model again without them.
        const sent = await deps.findSubmission({ modelHash: audit.modelHash, evidenceHash: earlier })
        if (sent && previous) {
          ledger.models[audit.key] = {
            ...previous, status: 'submitted', error: null,
            transactionHash: sent.transactionHash, blockNumber: sent.blockNumber,
          }
          await deps.writeLedger(ledger)
          tally.recovered += 1
          tally.rerun += 1
          tally.unsent.push(`${audit.key}: not sent: an earlier attempt's evidence is on-chain; the next submit prepares it again`)
          // Its other results are not lost, but they go out only with the next submit: say so, and exit 1, so a
          // submit run by hand is run again (on the last submit of an epoch they are otherwise lost).
          deps.warn((`${audit.key}: an earlier attempt's evidence is on-chain and the ledger is updated; `
            + `the results it did not hold are not sent yet. Run \`${deps.submitAgain}\` again to send them.`))
          continue
        }
      }
      await deps.writeEvidence(audit)
      if (deps.publish && !publication) publication = await deps.publish(audit)
      // Only a URI of exactly this evidence: an earlier attempt's names other evidence when its hash differs.
      const evidenceUri = publication?.uri
        ?? (previous && normalized(previous.evidenceHash) === normalized(audit.evidenceHash) ? previous.evidenceUri : '')
      // A DIFF is sent only with a publication of exactly this evidence: a confirmer reads which check flagged from
      // it (same-check.ts).
      if (audit.results.some((result) => result.verdict === verifierVerdict('DIFF')) && !publication) {
        // Its ledger entry goes, so the next submit prepares the model again and its other results are not stuck.
        delete ledger.models[audit.key]
        await deps.writeLedger(ledger)
        tally.held += 1
        tally.unsent.push(`${audit.key}: not sent: its DIFF has no publication of this evidence`)
        deps.warn((`${audit.key}: not sent: a DIFF goes out only with its evidence published to IPFS, and this evidence is not. `
          + 'Submit again with publication on; the DIFF is otherwise lost this epoch.'))
        continue
      }
      const entry = ledgerEntry(audit, evidenceUri, publication)
      ledger.models[audit.key] = entry
      await deps.writeLedger(ledger)

      const event = await deps.findSubmission(audit)
      if (event) {
        ledger.models[audit.key] = {
          ...entry,
          status: 'submitted',
          transactionHash: event.transactionHash,
          blockNumber: event.blockNumber,
          evidenceUri: event.evidenceUri || evidenceUri,
        }
        await deps.writeLedger(ledger)
        tally.recovered += 1
        deps.log('recovered', `${audit.key}: already recorded on-chain; ledger updated`)
        continue
      }

      const changed = await deps.recheckBeforeSend(audit)
      if (changed) {
        // Its ledger entry goes, so the next submit builds the audit again from the results that may
        // still be sent.
        delete ledger.models[audit.key]
        await deps.writeLedger(ledger)
        tally.held += 1
        // Its other rows are still unsent: say what to run, and exit non-zero so a submit run by hand is run again.
        tally.rerun += 1
        tally.unsent.push(`${audit.key}: held for a new check (${changed})`)
        deps.warn((`${audit.key}: not sent: ${changed}. Its other results are prepared again by \`${deps.submitAgain}\` `
          + '(or the next watch tick).'))
        continue
      }

      const { transactionHash, blockNumber } = await deps.submit(audit, evidenceUri)
      ledger.models[audit.key] = {
        ...entry,
        status: 'submitted',
        transactionHash,
        blockNumber,
        lastAttemptAt: new Date().toISOString(),
      }
      await deps.writeLedger(ledger)
      tally.submitted += 1
      deps.log('submitted', `${audit.key}: submitted ${audit.results.length} seller result(s) (${transactionHash})`)
    } catch (error) {
      if (error instanceof RunInProgressError) {
        // Held, not failed: nothing was published or sent, and the ledger is as it was.
        tally.heldForRun += 1
        tally.unsent.push(`${audit.key}: held while a verifier run is in progress`)
        deps.warn((`${audit.key}: ${error.message}`))
        continue
      }
      const message = asError(error).message
      const unmined = error instanceof ReceiptWaitTimeoutError ? error : null
      ledger.models[audit.key] = {
        ...(ledger.models[audit.key] ?? ledgerEntry(audit, publication?.uri ?? '', publication)),
        status: 'failed',
        error: message,
        ...(unmined ? { transactionHash: unmined.hashes.at(-1) ?? null } : {}),
        lastAttemptAt: new Date().toISOString(),
      }
      await deps.writeLedger(ledger)
      tally.failed += 1
      if (unmined) tally.notMined += 1
      tally.unsent.push(`${audit.key}: ${unmined ? 'sent but not mined' : `failed (${message.slice(0, 160)})`}`)
      deps.warn((`${audit.key}: ${describeSubmissionFailure(error)}`))
    }
  }
  return tally
}
