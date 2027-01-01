import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import chalk from 'chalk'
import pkg from '../../../../package.json' with { type: 'json' }
import { isVerifierWatchChild, verifierEvidenceDir } from '../../../verifier/health.js'
import { requireCurrentVerifier } from '../../../verifier/release-check.js'
import type { Command } from 'commander'
import { getAddress } from 'ethers'
import { loadConfig } from '../../../config/loader.js'
import { loadChannelView } from '../../../verifier/channel/view.js'
import { testPublicationFor } from '../../../verifier/test-publication.js'
import { verifierTestTiming } from './run.js'
import { requireCryptoConfig, requireVerificationSuite } from '../../payment-utils.js'
import { prepareV2Submission, submitV2 } from './submit-v2.js'
import { resolveAuditorSigner, signerAddressWithoutUnlock } from './auditor-identity.js'
import { parseIpfsGateway } from './ipfs-gateway.js'
import { getGlobalOptions } from '../types.js'
import { recheckStuckSubmit, recordSendHealth, recordSubmitCatch, reportSigner, shouldRecordSubmitHealth, SubmissionCancelledError, type SendHealth } from './submit-health.js'
import {
  waitForSubmitLock,
  type PublicationTarget,
} from './submit-workflow.js'

export {
  acquireSubmitLock,
  describeSubmissionFailure,
  earlierAttemptToCheck,
  epochSubmissionManifest,
  pendingTransactionCount,
  publish,
  reusablePublication,
  RunInProgressError,
  sendModelAudits,
  validateRunEpoch,
  type EpochWindow,
  type PublicationTarget,
  type SendLoopDeps,
  type SendLoopTally,
} from './submit-workflow.js'
export { warnUnsentPreviousEpoch } from '../../../verifier/health.js'
export {
  applyNothingToSend, applySendTallyToReport, confirmationsHeldForRecheck, everythingOnChain, modelsHeldBack, recheckStuckSubmitOnIdle,
  recordSubmitCatch, shouldRecordSubmitHealth, SubmissionCancelledError, unsubmittedModelsFor,
} from './submit-health.js'

interface SubmitOptions {
  runId?: string
  publishIpfs?: boolean
  ipfsGateway?: string
  dryRun?: boolean
  auditor?: string
  yes?: boolean
  rpcUrl?: string
  keystore?: string
  skipVersionCheck?: boolean
}

export function registerVerifierSubmitCommand(verifierCmd: Command): void {
  verifierCmd
    .command('submit')
    .description('Submit one audit per model and audit contract for the current epoch, merging every run of the epoch (approved auditors only)')
    .option('--run-id <run-id>', 'submit only this completed run instead of the whole epoch')
    .option('--no-publish-ipfs', 'do not publish the audit evidence to IPFS (by default each model audit\'s public evidence is pinned to Pinata and its ipfs:// URI recorded; needs PINATA_JWT)')
    .option('--ipfs-gateway <url>', 'read other auditors\' evidence only through this HTTP(S) IPFS gateway (default: try ipfs.io, then other public gateways)', parseIpfsGateway)
    .option('--dry-run', 'preview the audits without publishing or broadcasting')
    .option('--auditor <address>', 'with --dry-run: auditor address the audits are previewed for, so no signer is needed')
    .option('--yes', 'submit without an interactive confirmation prompt')
    .option('--rpc-url <url>', 'Base JSON-RPC URL override')
    .option('--keystore <path>', 'sign with this encrypted JSON keystore (e.g. a Foundry keystore) instead of verifier.keystore or the data-dir identity; the password is asked on the terminal')
    .option('--skip-version-check', 'submit even if the latest release audits differently from this CLI, or the check cannot be made')
    .action(withSubmitHealth(async (options, context) => {
      const { globalOptions, config, evidenceDir, report } = context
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
      const banksDir = config.verifier?.banksDir ?? join(globalOptions.dataDir, 'verifier', 'banks')
      // One submit or exchange per data dir at a time: the ledger is read once and rewritten after every model, so a
      // submit by hand next to `verifier watch`'s would lose updates and could send a model twice.
      if (!options.dryRun) {
        const lock = await waitForSubmitLock(evidenceDir)
        if (!lock) {
          console.warn(chalk.yellow(
            'Another `verifier submit` or `exchange` is still running on this data dir, so this one sends nothing. '
            + 'The next `antseed verifier submit` or watch tick tries again.',
          ))
          process.exitCode = 1
          report.skipped = true
          return
        }
        process.once('exit', () => lock.releaseSync())
      }
      if (options.auditor && !options.dryRun) throw new Error('--auditor is only valid with --dry-run')
      const overrides = rpcOverride ? { rpcUrl: rpcOverride } : {}
      const suite = requireVerificationSuite(config, overrides)
      await suite.assertWiring()
      // Check for completed runs before unlocking a keystore or requiring PINATA_JWT so an idle submit returns cleanly.
      const { window, submission } = await prepareV2Submission({
        suite, evidenceDir, testTiming, report, ...(options.runId ? { runId: options.runId } : {}),
      })
      if (!submission) {
        console.log(chalk.dim('Nothing to submit: no verifier run completed this epoch yet.'))
        report.unsubmittedModels = []
        report.idle = true
        // Warns a new auditor about missing ETH before the first submit fails.
        const idleSigner = await signerAddressWithoutUnlock({ config: config.verifier, dataDir: globalOptions.dataDir, keystoreFlag: options.keystore }).catch(() => null)
        if (idleSigner) reportSigner(context, suite, idleSigner)
        await recheckStuckSubmit(evidenceDir, report, suite)
        return
      }
      const { wallet: signer, address, source } = options.auditor
        ? { wallet: null, address: getAddress(options.auditor), source: 'flag' as const }
        : await resolveAuditorSigner({ config: config.verifier, dataDir: globalOptions.dataDir, keystoreFlag: options.keystore })
      reportSigner(context, suite, { address, source })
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
        config, suite, evidenceDir, banksDir, dataDir: globalOptions.dataDir, address, signer, testTiming, target,
        prefetched: { window, submission },
        health: context,
        // A run submitted by itself is sent as it is.
        channel: options.runId ? null : await loadChannelView({ suite, config: config.verifier, dataDir: globalOptions.dataDir, epoch: window.epoch, auditor: address }),
        ...(rpcOverride ? { rpcUrl: rpcOverride } : {}),
        ipfsGateway: testPublication?.gatewayUrl ?? options.ipfsGateway,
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
    }))
}

interface SubmitHealthContext extends SendHealth {
  globalOptions: ReturnType<typeof getGlobalOptions>
  config: Awaited<ReturnType<typeof loadConfig>>
  evidenceDir: string
}

/** Runs a submit and records how it went in the health snapshot when eligible (`shouldRecordSubmitHealth`). */
function withSubmitHealth(
  submit: (options: SubmitOptions, context: SubmitHealthContext) => Promise<void>,
): (options: SubmitOptions, command: Command) => Promise<void> {
  return async (options, command) => {
    const recordsHealth = shouldRecordSubmitHealth({ ...options, fromWatch: isVerifierWatchChild() })
    const report: SendHealth['report'] = { errors: [], skipped: !recordsHealth }
    const globalOptions = getGlobalOptions(command)
    let evidenceDir = verifierEvidenceDir(undefined, globalOptions.dataDir)
    let context: SubmitHealthContext | undefined
    try {
      const config = await loadConfig(globalOptions.config)
      evidenceDir = verifierEvidenceDir(config.verifier, globalOptions.dataDir)
      context = { globalOptions, config, evidenceDir, report }
      await submit(options, context)
    } catch (error) {
      recordSubmitCatch(report, error)
      throw error
    } finally {
      // A manual submit that did nothing leaves `submit.at` alone: a newer one would hide a crash of the watch's submit.
      if (recordsHealth && (!report.skipped || isVerifierWatchChild())) {
        await recordSendHealth(evidenceDir, context ?? { report })
      }
    }
  }
}

async function confirmSubmission(count: number): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error('refusing non-interactive on-chain submission without --yes')
  }
  const prompt = createInterface({ input: process.stdin, output: process.stdout })
  try {
    const answer = await prompt.question(`Submit ${count} model audit transaction(s)? [y/N] `)
    if (!['y', 'yes'].includes(answer.trim().toLowerCase())) throw new SubmissionCancelledError()
  } finally {
    prompt.close()
  }
}
