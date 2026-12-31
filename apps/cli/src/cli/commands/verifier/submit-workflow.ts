import { join } from 'node:path'
import chalk from 'chalk'
import type { Provider } from 'ethers'
import { ReceiptWaitTimeoutError, verifierVerdict } from '@antseed/node/payments'
import { acquirePidFileLock, LockHeldError, type FileLock } from '../../../verifier/atomic-files.js'
import type { VerifierRunManifestV1 } from '../../../verifier/audit-artifacts.js'
import { confirmationCell, loadEpochState, writeEpochSubmissionManifest } from '../../../verifier/epoch-plan.js'
import type { CoveredRun, UnsentItem } from '../../../verifier/epoch-submission-record.js'
import { verifierRunLockPath, type SubmitErrorStage, type SubmitStageError } from '../../../verifier/health.js'
import { prepareAuditPublication, publishVerificationToPinata, type PreparedVerificationPublication } from '../../../verifier/ipfs-publication.js'
import {
  canonicalEvidenceBytes,
  modelAuditUpstreams,
  type AuditPublicationV1,
  type ModelAuditLedgerEntryV1,
  type ModelAuditLedgerV1,
  type PreparedModelAudit,
} from '../../../verifier/model-audit.js'
import { retireEpochQuestionSet } from '../../../verifier/probe-bank.js'
import { publishVerificationToDirectory } from '../../../verifier/test-publication.js'
import type { TestTimingConfig } from '../../../verifier/test-timing.js'
import { asError, normalized } from '../../../verifier/utils.js'
import { confirmationsHeldForRecheck } from './submit-health.js'

/** Where `submit` publishes a model audit's evidence: Pinata (public IPFS), or this machine for a dry run on a fork. */
export type PublicationTarget = { kind: 'pinata'; jwt: string } | { kind: 'local-test'; directory: string }

/** An epoch on the chain's clock, in unix seconds. */
export interface EpochWindow {
  epoch: bigint
  startedAt: number
  endsAt: number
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

/**
 * The whole current epoch as one submission: for each model and seller, the latest result of any
 * run this epoch (see `writeEpochSubmissionManifest`).
 */
export async function epochSubmissionManifest(
  evidenceDir: string, epoch: bigint, testTiming: TestTimingConfig | null,
): Promise<{ manifest: VerifierRunManifestV1; runIds: string[]; runs: CoveredRun[]; held: UnsentItem[] } | null> {
  const state = await loadEpochState(evidenceDir, epoch.toString(), testTiming)
  if (state.manifests.length === 0) return null
  const manifest = await writeEpochSubmissionManifest(evidenceDir, state)
  console.log(chalk.dim(
    `Epoch ${epoch}: merging ${state.manifests.length} run(s) (${state.manifests.map((run) => run.runId.slice(0, 10)).join(', ')}); `
    + 'the latest result per model and seller is submitted.',
  ))
  const held = confirmationsHeldForRecheck([...state.cells.values()].map((cell) => confirmationCell(state, cell)))
  return { manifest, runIds: state.manifests.map((run) => run.runId), runs: state.manifests, held }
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

const LOCK_WAIT_MS = 10 * 60_000

/** `acquireSubmitLock`, waiting for a `submit` or `exchange` that goes on. Null once that takes too long, or `signal` aborts. */
export async function waitForSubmitLock(evidenceDir: string, signal?: AbortSignal, waitMs = LOCK_WAIT_MS): Promise<FileLock | null> {
  for (let until = 0; ;) {
    const lock = await acquireSubmitLock(evidenceDir)
    if (lock || signal?.aborted) return lock
    if (until === 0) {
      until = Date.now() + waitMs
      console.log(chalk.dim('Waiting for the `verifier submit` or `exchange` that is running on this data dir.'))
    }
    if (Date.now() >= until) return null
    await new Promise((resolve) => setTimeout(resolve, 2_000))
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
 * or null.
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
  assertSubmittable: () => Promise<void>,
): Promise<AuditPublicationV1> {
  let runLock: FileLock
  try {
    runLock = await acquirePidFileLock(verifierRunLockPath(evidenceDir), {
      heldMessage: 'a `verifier submit` is publishing audit evidence; run again when it has finished',
    })
  } catch (error) {
    if (error instanceof LockHeldError) throw new RunInProgressError(audit.model)
    throw error
  }
  try {
    await assertSubmittable()
    const packaged = await packageAudit(evidenceDir, manifest.runId, audit)
    const { retired } = await retireEpochQuestionSet({
      banksDir, model: audit.model, epoch: manifest.epoch, runId: manifest.runId, published: publishedQuestions(audit),
    })
    if (retired) {
      console.log(chalk.dim(`${audit.key}: its epoch ${manifest.epoch} questions are published with it; a later audit of ${audit.model} this epoch gets new ones`))
    }
    return await upload(packaged, target)
  } finally {
    await runLock.release()
  }
}

/** Everything of a written audit (`writeModelAuditEvidence`) that is published with it. */
export function packageAudit(evidenceDir: string, runId: string, audit: PreparedModelAudit): Promise<PreparedVerificationPublication> {
  return prepareAuditPublication({
    evidenceDir,
    runId,
    model: audit.key,
    evidenceHash: audit.evidenceHash,
    evidencePath: audit.evidencePath,
    evidenceBytes: canonicalEvidenceBytes(audit.evidence),
    referencePaths: audit.references.map((reference) => reference.path),
    auditEvidencePaths: audit.auditEvidencePaths,
    referenceEvidencePaths: audit.referenceEvidence.map((entry) => entry.path),
    upstreams: modelAuditUpstreams(audit),
  })
}

/** The questions an audit's evidence shows, for `retireEpochQuestionSet`. */
export function publishedQuestions(audit: PreparedModelAudit): Parameters<typeof retireEpochQuestionSet>[0]['published'] {
  return {
    referenceIds: audit.evidence.references.map((reference) => reference.referenceId),
    exchanges: (audit.evidence.referenceEvidence ?? []).map(({ referenceId, sha256 }) => ({ referenceId, sha256 })),
  }
}

export async function upload(packaged: PreparedVerificationPublication, target: PublicationTarget): Promise<AuditPublicationV1> {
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

/** What one submit's send loop needs from outside: the chain, the files and the publisher, so it can be tested apart. */
export interface SendLoopDeps {
  findSubmission: (audit: { modelHash: string; evidenceHash: string }) => Promise<{ transactionHash: string; blockNumber: number; evidenceUri?: string } | null>
  writeEvidence: (audit: PreparedModelAudit) => Promise<void>
  publish: ((audit: PreparedModelAudit) => Promise<AuditPublicationV1>) | null
  writeLedger: (ledger: ModelAuditLedgerV1) => Promise<void>
  /** The last read before a send: a reason not to send now, or null. Throws when it cannot read. */
  recheckBeforeSend: (audit: PreparedModelAudit) => Promise<string | null>
  submit: (audit: PreparedModelAudit, evidenceUri: string) => Promise<{ transactionHash: string; blockNumber: number | null }>
  warn: (line: string) => void
  log: (kind: 'recovered' | 'submitted', line: string) => void
  submitAgain: string
}

/** What a send loop did, for the summary. */
export interface SendLoopTally {
  submitted: number
  recovered: number
  rerun: number
  failed: number
  notMined: number
  deferred: number
  held: number
  heldForRun: number
  /** What this submit did not send (`recordSubmitOutcome`). */
  unsent: UnsentItem[]
  /** Why each model that failed or needs another submit did, tagged with the stage. */
  failures: SubmitStageError[]
}

/** Fresh zeroed tally for normal sends, deferred sends, and recovery-only runs. */
export function emptySendLoopTally(): SendLoopTally {
  return { submitted: 0, recovered: 0, rerun: 0, failed: 0, notMined: 0, deferred: 0, held: 0, heldForRun: 0, unsent: [], failures: [] }
}

export async function sendModelAudits(
  items: ReadonlyArray<{ audit: PreparedModelAudit; previous: ModelAuditLedgerEntryV1 | null }>,
  ledger: ModelAuditLedgerV1,
  deps: SendLoopDeps,
): Promise<SendLoopTally> {
  const tally: SendLoopTally = emptySendLoopTally()
  for (const { audit, previous } of items) {
    const unsent = (text: string) => tally.unsent.push({ model: audit.model, detail: `${audit.key}: ${text}` })
    if (tally.notMined > 0) {
      // The nonce after an unmined transaction would not mine before it either.
      tally.deferred += 1
      tally.failed += 1
      unsent('not sent after an unmined transaction')
      continue
    }
    let publication = reusablePublication(previous, audit.evidenceHash)
    let stage: SubmitErrorStage = 'other'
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
          unsent('not sent: an earlier attempt\'s evidence is on-chain; the next submit prepares it again')
          tally.failures.push({ stage: 'held', model: audit.model, error: new Error('an earlier attempt is on-chain') })
          // Its other results are not lost, but they go out only with the next submit: say so, and exit 1, so a
          // submit run by hand is run again (on the last submit of an epoch they are otherwise lost).
          deps.warn((`${audit.key}: an earlier attempt's evidence is on-chain and the ledger is updated; `
            + `the results it did not hold are not sent yet. Run \`${deps.submitAgain}\` again to send them.`))
          continue
        }
      }
      await deps.writeEvidence(audit)
      if (deps.publish && !publication) {
        stage = 'publish'
        publication = await deps.publish(audit)
        stage = 'other'
      }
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
        unsent('not sent: its DIFF has no publication of this evidence')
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

      let unread: unknown
      const changed = await deps.recheckBeforeSend(audit).catch((error: unknown) => {
        unread = error
        return asError(error).message
      })
      if (changed) {
        // Its ledger entry goes, so the next submit builds the audit again from the results that may
        // still be sent.
        delete ledger.models[audit.key]
        await deps.writeLedger(ledger)
        tally.held += 1
        // Its other rows are still unsent: say what to run, and exit non-zero so a submit run by hand is run again.
        tally.rerun += 1
        unsent(`held for a new check (${changed})`)
        // The read's own error, so an RPC error is alerted as one.
        tally.failures.push({ stage: 'held', model: audit.model, error: unread ?? new Error(changed) })
        deps.warn((`${audit.key}: not sent: ${changed}. Its other results are prepared again by \`${deps.submitAgain}\` `
          + '(or the next watch tick).'))
        continue
      }

      stage = 'transaction'
      const { transactionHash, blockNumber } = await deps.submit(audit, evidenceUri)
      stage = 'other'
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
        unsent('held while a verifier run is in progress')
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
      tally.failures.push({ stage, model: audit.model, error })
      if (unmined) tally.notMined += 1
      if (unmined) unsent('sent but not mined')
      else unsent(`failed (${message.slice(0, 160)})`)
      deps.warn((`${audit.key}: ${describeSubmissionFailure(error)}`))
    }
  }
  return tally
}
