import chalk from 'chalk'
import pkg from '../../../../package.json' with { type: 'json' }
import { requireCurrentVerifier } from '../../../verifier/release-check.js'
import { verifierRuleOverrides } from '../../../verifier/verifier-compat.js'
import type { Command } from 'commander'
import { readdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { canonicalHashBytes32, queryProfileHash, type KbfReferenceV1 } from '@antseed/fingerprints'
import { VERIFIER_VERDICT, modelHash, serviceHash } from '@antseed/node/payments'
import type { PeerInfo } from '@antseed/node'
import { resolveEffectiveBuyerConfig } from '../../../config/effective.js'
import { loadConfig } from '../../../config/loader.js'
import type { VerifierCLIConfig } from '../../../config/types.js'
import {
  appendVerifierEvent,
  epochDirectory,
  modelAuditsDirectory,
  modelAuditReportPath,
  modelAuditExtensionsDirectory,
  modelAuditSellersDirectory,
  modelReferencesDirectory,
  readVerifierRunManifest,
  writeEpochAuditSummary,
  writeModelAuditReports,
  writeModelAuditSummary,
  writeVerifierRunManifest,
  noteProgress,
  writeVerifierStatus,
  type EpochAuditSummaryV1,
  type ModelAuditSummaryV1,
  type VerifierRunManifestV1,
  type VerifierStatusV1,
} from '../../../verifier/audit-artifacts.js'
import { resolveAuditEpochWindow, type AuditEpochWindow, type OnchainEpochReader } from '../../../verifier/audit-epoch.js'
import { assignFirstLooks, auditModelListHash, confirmationAssignments, type AuditAssignment } from '../../../verifier/audit-assignment.js'
import { chainNow } from '../../../verifier/chain-clock.js'
import {
  describeHandover, handoverModelsFor, loadEpochModelAudits, type AuditHandover,
} from '../../../verifier/audit-handover.js'
import {
  createDepositsClient,
  createEmissionsGateClient,
  createVerificationSuite,
  loadCryptoContext,
  openChannelStore,
  requireCryptoConfig,
  requireVerificationSuite,
} from '../../payment-utils.js'
import { testPublicationFor } from '../../../verifier/test-publication.js'
import { auditKind, withChannelReports, type ServiceAuditKind } from '../../../verifier/channel/reports.js'
import { loadChannelView, type ChannelView } from '../../../verifier/channel/view.js'
import { v2CanAct, v2ReportSource, v2ReportSources, v2Rosters, type V2ReportSource } from '../../../verifier/run-chain.js'
import type { VerificationV2Suite } from '@antseed/node/payments'
import { describeTestTiming, testTimingFor, type TestTimingConfig } from '../../../verifier/test-timing.js'
import type { AntseedConfig } from '../../../config/types.js'
import {
  ConcurrencyLimiter,
  KeyedSerialLimiter,
  SerialOperationQueue,
  mapConcurrently,
  mapInLanes,
} from '../../../verifier/audit-concurrency.js'
import { acquirePidFileLock, DamagedFileError, moveDamagedAside, readJsonIfExists, writeJsonAtomic } from '../../../verifier/atomic-files.js'
import { findAdvertisedService, modelServiceNames } from '../../../verifier/service-discovery.js'
import { configuredVerifierModels, resolveVerifierCommandModels, verifierModelServices } from '../../../verifier/model-config.js'
import { describeAuditorSource, resolveAuditorAddress } from './auditor-identity.js'
import { parseIpfsGateway } from './ipfs-gateway.js'
import { alreadyJudgedOnEveryContract, type OtherOpinion } from '../../../verifier/third-opinion.js'
import { loadPlannerOtherOpinions } from '../../../verifier/module-reports.js'
import { attachFirstFlags, createPublishedFlagReader, isFreshConfirmation } from '../../../verifier/same-check.js'
import { fetchIpfsText } from '@antseed/model-verifier'
import { DIFF_HOLD_EPOCHS, diffHolds, type DiffHolds } from '../../../verifier/diff-hold.js'
import { auditorRemovedMessage, createAuditorApprovalGate } from '../../../verifier/auditor-approval.js'
import { asError, normalized } from '../../../verifier/utils.js'
import { DepositGate, type BuyerDeposit } from '../../../verifier/deposit-gate.js'
import { AuditNotStarted } from '../../../verifier/audit-method.js'
import { testsOfRun } from '../../../verifier/audit-screens.js'
import { labAccessFrom } from '../../../verifier/methods/signature/lab-access.js'
import { flipsMasterIn } from '../../../verifier/methods/flips/flips-run.js'
import { bankRouteOracle } from '../../../verifier/reference-oracle.js'
import {
  auditableSellerOffers,
  auditableSellers,
  classifyScheduledTarget,
  classifyVerificationTargetServices,
  loadBuyerProxySnapshot,
  readModelAuditCheckpoints,
  retainsBillingRecord,
  verifyModelTarget,
  DEFAULT_AUDIT_MAX_TIMEOUT_MS,
  type ModelVerificationFailure,
  type ModelVerificationResumeInput,
  type ModelVerificationSkip,
  type ModelVerificationTargetResult,
  type ProxyVerificationContext,
  type VerificationTargetPolicy,
  type VerificationTargetWork,
} from '../../../verifier/model-run.js'
import {
  DEFAULT_MAX_RESERVE_AMOUNT_USDC,
  depositShortfall,
  PreRunError,
  type PreRunProblems,
} from '../../../verifier/pre-run-checks.js'
import { buyerCapShortfall, describeAuditPriceCap, requiredBuyerCap, resolveAuditPriceCaps } from '../../../verifier/audit-price.js'
import { loadConfiguredVerifierModelCatalog, loadHighestEndpointPrice, loadVerifierModelCatalog } from '../../../verifier/openrouter-catalog.js'
import {
  epochQuestionSetPath,
  epochSetCalibrationProblem,
  isRetiredEpochQuestionSetReference,
  loadEpochQuestionSet,
  RETIRED_SET_VOID_REASON,
  retiredEpochQuestionSetCount,
  missingBankReferenceExchanges,
  loadModelAuditReservation,
  reserveExtensionReference,
  reserveModelAuditReference,
  voidModelAuditReference,
} from '../../../verifier/probe-bank.js'
import {
  addAuditCostSummaries,
  emptyAuditCostSummary,
  verifyProxyAuditEvidenceFile,
  type ProxyAuditEvidenceV1,
} from '../../../verifier/proxy-evidence.js'
import { openResponseAuthReader } from '../../../verifier/response-auth-reader.js'
import { openRequestSpendReader, type RequestSpendReader } from '../../../verifier/spend-reader.js'
import { writeEpochOverview } from '../../../verifier/epoch-overview.js'
import {
  CONFIRMATION_ATTEMPTS,
  AUDITOR_FAILURE_ATTEMPTS,
  SELLER_RETRY_SPACING_SECONDS,
  CONFIRMATION_RECHECK_SPACING_SECONDS,
  sellerRetryWaitUntil,
  countPlan,
  decideRetryGiveUps,
  writeRetryGiveUps,
  type RetryGiveUpV1,
  epochCellKey,
  reportCellKey,
  reportKey as liveReportKey,
  sharedConfirmationCell,
  summaryConfirming,
  heldForConfirmationRecheck,
  retryGiveUpCells,
  epochModelRows,
  loadEpochState,
  type EpochCell,
  type EpochState,
} from '../../../verifier/epoch-plan.js'
import {
  addModelAuditProblems, createWatchProgressReporter, earliestConfirmation, epochHealth, healthReason, isRpcError, isSubmittableResult, isVerifierWatchChild, lostEpochNoticeExpired, recordDepositPause, recordDepositSufficient, recordRunHealth, updateVerifierHealth, VERIFIER_WATCH_ENV, verifierEvidenceDir, verifierRunLockPath, warnUnsentPreviousEpoch,
  type ConfirmationScan, type RunAuditProblems,
} from '../../../verifier/health.js'
import { ChainUnreadableError } from '../../../verifier/errors.js'
import { getGlobalOptions } from '../types.js'
import { BUILD_REQUEST_RUNS, ensureEpochQuestionSet } from '../../../verifier/ensure-auditable-reference.js'
import {
  MIN_SECONDS_FOR_ANOTHER_ROUND,
  PEER_LIST_MAX_AGE_MS,
  auditWindowWait,
  listAuditWindows,
  openAuditWindow,
  readAuditWindow,
  windowIncludesSeller,
  type AuditWindowV1,
} from '../../../verifier/audit-window.js'
import { createReferenceRequestLimiter, referenceConcurrencyWarning } from '../../../verifier/model-reference.js'
import { runExtensionRounds, type ExtensionRoundStats } from '../../../verifier/extension-round.js'
import { auditDecision, closeCallRuleForExtensions, earliestSetTime, extensionSets, latestExtension, settleAuditVerdict } from '../../../verifier/close-call.js'
import {
  decidedRecords, describeAuditCheck, flaggedSummaryChecks, localConfirmationDecision, recordsOf, resumeMaterialFor, sameConfirmation, testsInRunLine, withoutOrphans,
  type ConfirmationIdentity, type StoredCheckRecords,
} from '../../../verifier/audit-checks.js'
import {
  confirmationTargetsByModel,
  firstLookAnswersConfirmation,
  describeTallies,
  dropSettledConfirmations,
  firstConfirmationEnd,
  loadDisputedSellers,
  loadEpochAuditEvents,
  localResultAnswersConfirmation,
  auditableConfirmation,
  mergeConfirmationTargets,
  ownLatestReports,
  reportKey,
  type ConfirmationTarget,
} from '../../../verifier/pending-confirmations.js'
import { readModuleReports } from '../../../verifier/module-reports.js'
import { ownAgents } from '../../../verifier/own-agents.js'
import { auditFinishedAt, resultTimeKey, sentAuditTimes } from '../../../verifier/model-audit.js'
import { closeFinishedWindowsRecovering, recoveringFirstLooks } from '../../../verifier/first-look-recovery.js'
import { ownReportFinishedAt } from '../../../verifier/submission-delta.js'
import { getAddress } from 'ethers'
import { loadPendingExtensions, pendingExtensionKey, type PendingExtension } from '../../../verifier/pending-extensions.js'
import { VerifierRunProgress } from './run-progress.js'
import { failureOutcomeReason } from '../../../verifier/outcome-reason.js'
import {
  writeModelAuditManifest,
  writeModelProbeConsensusEvidence,
} from '../../../verifier/model-consensus-evidence.js'

export interface RunOptions {
  all?: boolean
  auditor?: string
  peer?: string
  resumeRun?: string
  /** `--no-enroll` sets this to false. */
  enroll?: boolean
  maxEnrollmentRequests?: string
  ignorePreRunChecks?: boolean
  fresh?: boolean
  ipfsGateway?: string
  skipVersionCheck?: boolean
  maxRounds?: string
  /** `--no-confirm` sets this to false. */
  confirm?: boolean
}

/** Reference requests per model a run may spend on enrollment when `--max-enrollment-requests` isn't given. */
export const DEFAULT_ENROLLMENT_REQUESTS = 2_000

/** Rounds per run when `--max-rounds` isn't given. */
export const DEFAULT_MAX_ROUNDS = 3

/**
 * `run` options that `verifier watch` takes too and passes to every tick's run, only when given, so
 * a tick runs with run's own defaults otherwise. `flags`/`description` are commander's.
 */
export const RUN_TUNING_OPTIONS = [
  {
    flags: '--no-enroll',
    description: 'never build questions; a model without this epoch\'s question set is not audited',
    args: (options: RunOptions) => options.enroll === false ? ['--no-enroll'] : [],
  },
  {
    flags: '--max-enrollment-requests <count>',
    description: `physical reference requests per model and round a question build may make, including retries (default: ${DEFAULT_ENROLLMENT_REQUESTS}). `
      + `An unfinished build continues in the next round or run, up to verifier.referenceMaxRequestsPerBuild in total (default: ${BUILD_REQUEST_RUNS} × this)`,
    args: (options: RunOptions) => options.maxEnrollmentRequests !== undefined ? ['--max-enrollment-requests', options.maxEnrollmentRequests] : [],
  },
  {
    flags: '--ignore-pre-run-checks',
    description: 'print the pre-run check problems as warnings and run anyway',
    args: (options: RunOptions) => options.ignorePreRunChecks ? ['--ignore-pre-run-checks'] : [],
  },
  {
    flags: '--max-rounds <count>',
    description: `rounds per run: after a round, retry what is left (failures, close calls waiting for extra questions) until nothing is left or a round makes no progress (default: ${DEFAULT_MAX_ROUNDS})`,
    args: (options: RunOptions) => options.maxRounds !== undefined ? ['--max-rounds', options.maxRounds] : [],
  },
  {
    flags: '--no-confirm',
    description: 'do not audit sellers whose verdicts from other auditors this epoch still wait for a confirmation',
    args: (options: RunOptions) => options.confirm === false ? ['--no-confirm'] : [],
  },
] as const

/** The `run` arguments for the tuning options set in `options`. */
export function runTuningArgs(options: RunOptions): string[] {
  return RUN_TUNING_OPTIONS.flatMap((option) => option.args(options))
}

/** Rejects tuning options that `run` would reject, so `watch` fails at start instead of on every tick. */
export function validateRunTuningOptions(options: RunOptions): void {
  enrollmentRequestBudget(options)
  maxRunRounds(options)
}

/**
 * Reference requests per model the run may spend building fresh questions, or null when it may not
 * build any. Enrollment is on by default: it only calls the reference API for a model whose bank is
 * too small, or whose sellers have already seen too much of it. `--no-enroll` turns it off, and a
 * `--resume-run` repair never enrolls.
 */
export function enrollmentRequestBudget(options: RunOptions): number | null {
  if (options.enroll === false) {
    if (options.maxEnrollmentRequests !== undefined) throw new Error('--max-enrollment-requests cannot be combined with --no-enroll')
    return null
  }
  if (options.resumeRun) {
    if (options.maxEnrollmentRequests !== undefined) {
      throw new Error('--resume-run only repairs a run and never builds fresh questions; drop --max-enrollment-requests')
    }
    return null
  }
  if (options.maxEnrollmentRequests === undefined) return DEFAULT_ENROLLMENT_REQUESTS
  const budget = Number(options.maxEnrollmentRequests)
  if (!Number.isSafeInteger(budget) || budget <= 0) {
    throw new Error('--max-enrollment-requests must be a positive integer (requests per model)')
  }
  return budget
}

/**
 * Reads the epoch the verification contracts check on submit (the registry's pinned gate). Without them it falls back to
 * the configured emissions gate.
 */
export function auditEpochReader(config: AntseedConfig): OnchainEpochReader {
  const registry = runV2Suite(config)?.registry
  if (!registry) return createEmissionsGateClient(config)
  return {
    currentEpoch: async () => Number(await registry.currentEpoch()),
    genesis: async () => Number(await registry.genesis()),
    epochDuration: async () => Number(await registry.epochDuration()),
  }
}

/** Why an assigned run stops when the on-chain epoch cannot be read, and what happens next. */
export function chainUnreachableMessage(): string {
  return 'the chain could not be read (on-chain epoch unavailable), so this auditor\'s models for the epoch are unknown and nothing was audited. '
    + 'Nothing is lost: `verifier watch` tries again at its next tick, and by hand you can run `antseed verifier run` again once the RPC answers. '
    + 'If it keeps happening, check payments.crypto.rpcUrl and add payments.crypto.fallbackRpcUrls.'
}

/**
 * The auditor's share of the audited models this epoch, round robin over the approved auditors (see
 * `assignAuditModelsRoundRobin`). Needs the on-chain epoch: the UTC-day fallback has no epoch
 * number to rotate on, and its evidence could not be submitted anyway.
 */
export function resolveAssignedAuditModels(
  config: AntseedConfig,
  auditor: string,
  epoch: AuditEpochWindow,
  /** The auditors that can report to each audit contract (`v2Rosters`). */
  rosters: ReadonlyArray<readonly string[]>,
): AuditAssignment {
  if (epoch.source !== 'onchain') {
    // Usually a short RPC outage. Auditing a model by hand would not help: without the on-chain epoch
    // its evidence cannot be submitted either.
    throw new ChainUnreadableError(chainUnreachableMessage())
  }
  const availableModels = configuredVerifierModels(config.verifier)
  if (availableModels.length === 0) throw new Error('no audited models are built into this CLI')
  if (!rosters.flat().some((address) => address.toLowerCase() === auditor.toLowerCase())) {
    throw new Error(
      `${auditor} is not an approved auditor (it holds no KBF or integrity role on the auditor registry), so it has no assigned models. `
      + 'Ask to be approved (see How audits run), or run `verifier run <model>` or `--all` to audit without submitting.',
    )
  }
  return assignFirstLooks({ rosters, epoch: epoch.epoch, availableModels }).find((entry) => entry.auditor === getAddress(auditor))!
}

/**
 * Unix seconds now, from the chain when the verification contracts are configured (`chainNow`: the latest
 * block's timestamp), else the wall clock. Everything that depends on how far the epoch has come
 * (the confirmation fallback, the auditor handover, the time left) reads it, so every auditor sees
 * the same time and on a local fork it follows the fork's time.
 */
export function chainClock(config: AntseedConfig): () => Promise<number> {
  const suite = runV2Suite(config)
  return () => (suite ? chainNow(suite.provider) : Promise.resolve(Math.floor(Date.now() / 1_000)))
}

/**
 * The models this auditor stands in for this epoch (`auditHandovers`): those whose assigned auditor
 * has not audited them by halfway through the epoch, handed to the next active auditor in the
 * model's rotation. Nothing when the epoch is not on-chain or no verification contracts are
 * configured; a failed read is a warning, not a stop.
 */
export async function loadRunHandovers(input: {
  config: AntseedConfig
  auditor: string
  epochWindow: AuditEpochWindow
  /** The auditors that can report to each audit contract (`v2Rosters`), in the order of its reports. */
  rosters: ReadonlyArray<readonly string[]>
  now: number
  dataDir?: string
}): Promise<AuditHandover[]> {
  if (input.epochWindow.source !== 'onchain') return []
  let shared: Awaited<ReturnType<typeof sharedReportSources>>
  try {
    if (!runV2Suite(input.config)) return []
  } catch {
    return []
  }
  try {
    shared = await sharedReportSources(input)
  } catch (error) {
    console.warn(chalk.yellow(`Could not read this epoch's model audits for the auditor handover: ${asError(error).message}`))
    return []
  }
  const { sources, channel } = shared
  const handovers = new Map<string, AuditHandover>()
  for (const [index, client] of sources.entries()) {
    try {
      const auditors = input.rosters[index] ?? []
      const audits = await loadEpochModelAudits({
        reader: client,
        epoch: input.epochWindow.epoch,
        epochStartedAt: input.epochWindow.startedAt,
        deploymentBlock: client.deploymentBlock,
      })
      for (const entry of handoverModelsFor(input.auditor, {
        auditors,
        epoch: input.epochWindow.epoch,
        availableModels: configuredVerifierModels(input.config.verifier),
        audits,
        epochStartedAt: input.epochWindow.startedAt,
        epochEndsAt: input.epochWindow.endsAt,
        now: input.now,
        ...(channel ? { progress: channel.progress, lastPostAt: channel.reports.lastPostAt } : {}),
      })) if (!handovers.has(entry.model)) handovers.set(entry.model, entry)
    } catch (error) {
      console.warn(chalk.yellow(`Could not read this epoch's ${client.label} audits for the auditor handover: ${asError(error).message}`))
    }
  }
  return [...handovers.values()].sort((left, right) => left.model.localeCompare(right.model))
}

/** Those of `models` that another auditor is auditing now (`ChannelView.workedOn`). */
async function takenOverModels(input: Parameters<typeof sharedReportSources>[0], models: readonly string[]): Promise<string[]> {
  if (input.epochWindow.source !== 'onchain') return []
  const { channel } = await sharedReportSources(input)
  return models.filter((model) => channel?.workedOn.has(normalized(modelHash(model))))
}

const runSuites = new WeakMap<AntseedConfig, VerificationV2Suite | null>()

/**
 * The V2 verification contracts this process reads, one suite per loaded config so its readers share one provider; null
 * when this chain has none configured. Throws when only some of the four core addresses are set.
 */
export function runV2Suite(config: AntseedConfig): VerificationV2Suite | null {
  let suite = runSuites.get(config)
  if (suite === undefined) {
    suite = config.payments?.crypto ? createVerificationSuite(config) : null
    runSuites.set(config, suite)
  }
  return suite
}

/** As `runV2Suite`, for what cannot run without the contracts: throws saying how to configure them. */
function requiredV2Suite(config: AntseedConfig): VerificationV2Suite {
  return runV2Suite(config) ?? requireVerificationSuite(config)
}

/**
 * The auditors the models rotate over, per audit contract (`v2Rosters`): the ones that hold its role now (the auditor
 * registry keeps no past epochs).
 */
export async function loadApprovedAuditors(config: AntseedConfig, epoch: AuditEpochWindow): Promise<string[][]> {
  return v2Rosters(requiredV2Suite(config), BigInt(epoch.epoch))
}

/** The contract whose model reports this run reads: KBF V2's. */
export function modelReportReader(config: AntseedConfig, epoch: AuditEpochWindow, dataDir?: string): V2ReportSource {
  return v2ReportSource(requiredV2Suite(config), BigInt(epoch.epoch), { dataDir: dataDir ?? null })
}

/**
 * Other auditors' opinions this epoch on each contract `auditor` can report to, KBF V2's first; KBF V2's alone when it can
 * report to none (`verifier run <model>` without a role). A contract it cannot report to never makes it audit a seller.
 * Billing reports that cannot be read are left out while KBF V2's are there: the sellers wait for the next tick's read.
 */
export async function loadOthersOpinions(
  sources: readonly V2ReportSource[], auditor: string, epoch: bigint, epochStartedAt: number,
): Promise<Array<ReadonlyMap<string, ReadonlyMap<string, OtherOpinion>>>> {
  // Asked only when there is a choice, and a role that cannot be read never stops a run: KBF V2's opinions stand then.
  const able = sources.length === 1 ? [true] : await Promise.all(sources.map((source, index) => (
    source.revokedAuditors([auditor]).then((revoked) => revoked.size === 0, () => index === 0)
  )))
  const mine = sources.filter((_, index) => able[index])
  const read = await Promise.all((mine.length > 0 ? mine : sources.slice(0, 1)).map(async (source, index) => {
    try {
      return await loadPlannerOtherOpinions({ reader: source, epoch, epochStartedAt, me: auditor })
    } catch (error) {
      if (index === 0) throw error
      console.warn(chalk.yellow(`Could not read this epoch's ${source.label} reports of other auditors: ${asError(error).message}`))
      return null
    }
  }))
  return read.filter((opinions) => opinions !== null)
}

/** The report sources that take part now with what the auditor channel shows `auditor`, and what else it shows. */
async function sharedReportSources({ config, epochWindow, dataDir, auditor }: {
  config: AntseedConfig; epochWindow: AuditEpochWindow; dataDir?: string; auditor: string
}): Promise<{ sources: V2ReportSource[]; channel: ChannelView | null }> {
  const suite = requiredV2Suite(config)
  const epoch = BigInt(epochWindow.epoch)
  const sources = await v2ReportSources(suite, epoch, { dataDir })
  const channel = await loadChannelView({ suite, config: config.verifier, dataDir, epoch, auditor })
  const window = { epoch, startedAt: epochWindow.startedAt, endsAt: epochWindow.endsAt }
  return { sources: channel ? sources.map((source) => withChannelReports(source, channel.reports, window)) : sources, channel }
}

/** This epoch's disputed sellers for the overview; none when the epoch is not on-chain or no verification contracts are configured. */
async function epochDisputes(config: AntseedConfig, epochWindow: AuditEpochWindow, dataDir?: string): Promise<Set<string>> {
  if (epochWindow.source !== 'onchain') return new Set()
  try {
    const client = modelReportReader(config, epochWindow, dataDir)
    return await loadDisputedSellers({ reader: client, epochStartedAt: epochWindow.startedAt, deploymentBlock: client.deploymentBlock })
  } catch {
    return new Set()
  }
}

/**
 * Agent ids of the model's sellers with a verdict on either contract since the last epoch began. An `UNDETERMINED` one may
 * have been gone then already. Billing reports that can't be read are left out: KBF V2's name nearly the same sellers.
 */
async function sellersAuditedSinceLastEpoch(config: AntseedConfig, epochWindow: AuditEpochWindow, model: string, dataDir?: string): Promise<Set<string>> {
  const suite = epochWindow.source === 'onchain' ? runV2Suite(config) : null
  if (!suite) return new Set()
  const { startedAt, endsAt } = epochWindow
  const epoch = BigInt(epochWindow.epoch)
  const sellers = new Set<string>()
  const read = async (reader: V2ReportSource, epochStartedAt: number): Promise<void> => {
    for (const event of await loadEpochAuditEvents({ reader, epochStartedAt, deploymentBlock: reader.deploymentBlock })) {
      if (normalized(event.modelHash) === normalized(modelHash(model)) && event.verdict !== VERIFIER_VERDICT.UNDETERMINED) sellers.add(String(event.agentId))
    }
  }
  // A billing source has the reports of its own epoch alone.
  for (const [of, since] of [[epoch, startedAt], [epoch - 1n, 2 * startedAt - endsAt]] as const) {
    if (of < 0n) continue
    for (const source of await v2ReportSources(suite, of, { dataDir })) {
      try {
        await read(source, since)
      } catch (error) {
        if (source.label !== 'billing') throw error
      }
    }
  }
  return sellers
}

/**
 * Reports other auditors made this epoch that wait for a confirmation this auditor is to give, as
 * the sellers to audit per model. Confirmations rotate like the assignment
 * (`auditorRotationForModel`): one auditor at a time, for at most two opinions on a seller per model
 * and epoch (see `pendingConfirmations`). Nothing when the epoch is not on-chain or no verification contracts are
 * configured; a failed read is a warning, not a stop.
 */
/** A confirmation assigned to this auditor that this run does not audit, and why. */
export interface UnauditedConfirmation {
  model: string
  agentId: bigint
  service: string
  reason: string
}

export function confirmationPlanKey(model: string, agentId: bigint | string): string {
  return `${model.toLowerCase()}:${agentId}`
}

/**
 * The confirmations assigned to this auditor that the run's plan has no audit for. `audited` holds
 * the plan keys that got a target, and `reasons` why each of the seller's peers did not.
 * A seller none of whose peers the buyer sees has no reasons.
 */
export function unauditedConfirmations(input: {
  confirmations: ReadonlyMap<string, ReadonlyMap<string, ConfirmationTarget>>
  plannedModels: readonly string[]
  audited: ReadonlySet<string>
  reasons: ReadonlyMap<string, readonly string[]>
}): UnauditedConfirmation[] {
  const planned = new Set(input.plannedModels.map((model) => model.toLowerCase()))
  const unaudited: UnauditedConfirmation[] = []
  for (const [model, targets] of input.confirmations) {
    for (const target of targets.values()) {
      const key = confirmationPlanKey(model, target.agentId)
      if (input.audited.has(key)) continue
      const reasons = [...new Set(input.reasons.get(key) ?? [])]
      const reason = !planned.has(model.toLowerCase())
        ? `${model} is not audited in this run (see the warnings above)`
        : reasons.length > 0 ? reasons.join('; ') : 'the buyer sees no peer for this seller agent now'
      unaudited.push({ model, agentId: target.agentId, service: target.service, reason })
    }
  }
  return unaudited
}

interface RunConfirmations {
  targets: Map<string, Map<string, ConfirmationTarget>>
  /** What this scan found for this auditor; undefined when the reports could not be read. */
  confirmation?: ConfirmationScan | undefined
}

export async function loadRunConfirmations(input: {
  config: AntseedConfig
  dataDir: string
  auditorFlag?: string
  ipfsGateway?: string
  epochWindow: AuditEpochWindow
  /** Models whose waiting reports this run may confirm. */
  models: readonly string[]
  now?: number
  /** Wall-clock Unix ms captured alongside `now` before the scan so slow scans do not delay warnings. */
  observedAt?: number
  /** A dry run's `verifier.testTiming` (`verifierTestTiming`); without it, the rules' waits. */
  testTiming?: TestTimingConfig | null
}): Promise<RunConfirmations> {
  const checkedAt = input.observedAt ?? Date.now()
  const nowSec = input.now ?? Math.floor(checkedAt / 1_000)
  if (input.epochWindow.source !== 'onchain' || input.models.length === 0) {
    return { targets: new Map() }
  }
  const suite = runV2Suite(input.config)
  if (!suite) return { targets: new Map() }
  let auditor: string
  let sources: V2ReportSource[]
  let channel: ChannelView | null
  try {
    auditor = (await resolveAuditorAddress({ config: input.config.verifier, dataDir: input.dataDir, flag: input.auditorFlag })).address
    ;({ sources, channel } = await sharedReportSources({ ...input, auditor }))
  } catch (error) {
    console.warn(chalk.yellow(`Could not read reports waiting for a confirmation: ${asError(error).message}`))
    return { targets: new Map() }
  }
  // A waiting KBF DIFF and a waiting billing FAULT each ask for a second auditor.
  const contracts: RunConfirmations[] = []
  for (const source of sources) contracts.push(await confirmationsFrom(source, auditor, channel, { ...input, now: nowSec, observedAt: checkedAt }))
  const merged = mergeConfirmationTargets(contracts.map(({ targets }) => targets))
  for (const [model, targets] of merged) {
    for (const { agentId, service, next } of targets.values()) {
      if (next) console.log(chalk.yellow(`  ${model}: agent ${agentId} waits for a confirmation on ${next.service} too; it is audited once the one on ${service} has its answer`))
    }
  }
  return { targets: merged, confirmation: earliestConfirmation(contracts.map(({ confirmation }) => confirmation)) }
}

/** The waiting reports of one audit contract (KBF V2 or billing), as confirmation targets for `auditor`. */
async function confirmationsFrom(
  client: V2ReportSource, auditor: string, channel: ChannelView | null,
  input: Parameters<typeof loadRunConfirmations>[0] & { now: number; observedAt: number },
): Promise<RunConfirmations> {
  let confirmation: ConfirmationScan | undefined
  try {
    const { events, auditors, payoutByAuditor, revoked, required, blockTimestamps, pending: waiting } = await readModuleReports(client, {
      epoch: input.epochWindow.epoch,
      epochStartedAt: input.epochWindow.startedAt,
      now: input.now,
      auditor,
      auditedModels: configuredVerifierModels(input.config.verifier),
      models: input.models,
      timing: input.testTiming,
    })
    // The contract counts payout addresses: auditors that share one are one.
    const voters = new Set(auditors.map((entry) => payoutByAuditor.get(entry) ?? entry)).size
    const verdict = client.label === 'billing' ? 'billing FAULT' : 'DIFF'
    if (required > voters) {
      console.warn(chalk.yellow(
        `A ${verdict} needs ${required} auditors with their own payout address but only ${voters} ${voters === 1 ? 'is' : 'are'} approved; no ${verdict} can be recorded.`,
      ))
    }
    const pending = await dropSettledConfirmations(waiting, client, BigInt(input.epochWindow.epoch))
    if (pending.length > 0) {
      const mine = pending.filter((entry) => entry.mine).length
      console.log(chalk.cyan(`${client.label} reports waiting for a confirmation this epoch: ${pending.length}, ${mine} for this auditor`))
      for (const entry of pending) {
        const who = entry.mine ? 'for this auditor'
          : entry.disputed ? 'two auditors disagree, nobody else is asked'
            : entry.confirmer ? `confirmer ${entry.confirmer}` : 'every other approved auditor has reported or owns the seller'
        console.log(chalk.cyan(`  ${entry.model}: agent ${entry.agentId} ${describeTallies(entry.waiting)} (${who})`))
      }
    }
    // The other auditor may have audited the seller under its own spelling of the model.
    const peers = pending.some((entry) => entry.mine)
      ? await loadBuyerProxySnapshot(input.dataDir).then((buyer) => buyer.peers, () => [])
      : []
    const servicesFor = (model: string) => modelServiceNames(peers, verifierModelServices(input.config.verifier, model))
    const targets = confirmationTargetsByModel(pending, servicesFor)
    confirmation = { endsAt: firstConfirmationEnd(pending, servicesFor, input.epochWindow.endsAt), checkedAt: input.observedAt, chainNow: input.now }
    // Confirmations of this auditor's that cannot become a target: one per seller and model is
    // audited per run, and only on a service that is a name of the model.
    for (const entry of pending) {
      if (!entry.mine) continue
      const target = targets.get(entry.model)?.get(entry.agentId.toString())
      if (target && normalized(serviceHash(target.service)) === normalized(entry.serviceHash)) continue
      console.log(chalk.yellow(
        `  ${entry.model}: agent ${entry.agentId} is not audited in this run: ${target
          ? `this seller's confirmation on ${target.service} is audited first; this one waits for a later run`
          : `the reported service is no configured name of ${entry.model}, and no seller offers the model under it now`}`,
      ))
    }
    dropUnannounced(targets, channel, auditKind(client))
    // Which check flagged first is read before the seller is audited, so the confirmation runs that check to its
    // end (`model-run.ts`). A confirmation whose first evidence cannot be read, or that is younger than an hour,
    // is not audited now: its result could not be sent (same-check.ts), and the next run tries again.
    const testPublication = input.config.verifier?.testPublication
      ? testPublicationFor(input.config.verifier.testPublication, requireCryptoConfig(input.config).rpcUrl)
      : null
    const voter = await client.payoutOf(auditor)
    await attachFirstFlags(targets, {
      events,
      auditor: voter,
      revoked,
      now: input.now,
      // A dry run on a local fork reads the publication from this machine (`verifier.testPublication`, refused off a local RPC).
      reader: createPublishedFlagReader(
        client, (cidPath) => fetchIpfsText(cidPath, { ipfsGateway: testPublication?.gatewayUrl ?? input.ipfsGateway }),
      ),
      log: (line) => console.log(chalk.yellow(line)),
      timing: input.testTiming,
    })
    // When this auditor reported on a seller in a round the contract no longer counts, a local
    // result only answers the confirmation if its audit finished after the audit behind that report: the ordering
    // submit uses (`ownReportFinishedAt`), so a correction counted as done here is one submit sends.
    const ownReports = ownLatestReports(events, voter)
    // Results submitted together share a block, so each block is read once.
    const timestamps = new Map(blockTimestamps)
    const blockTimestamp = async (block: number): Promise<number> => {
      let timestamp = timestamps.get(block)
      if (timestamp === undefined) {
        const header = await client.provider.getBlock(block)
        if (!header) throw new Error(`block ${block} of an earlier report is unavailable`)
        timestamp = header.timestamp
        timestamps.set(block, timestamp)
      }
      return timestamp
    }
    let sent: Map<string, Record<string, number>> | null = null
    for (const [model, agents] of targets) {
      for (const target of agents.values()) {
        const own = ownReports.get(reportKey(target.agentId, serviceHash(target.service), modelHash(model)))
        if (!own) continue
        sent ??= await sentAuditTimes(
          verifierEvidenceDir(input.config.verifier, input.dataDir),
          (await client.provider.getNetwork()).chainId, getAddress(client.contractAddress),
        )
        const key = resultTimeKey(target.agentId, serviceHash(target.service))
        target.ownReportedAt = await ownReportFinishedAt(
          own, async (value) => (value.transactionHash ? sent!.get(value.transactionHash.toLowerCase())?.[key] ?? null : null), { blockTimestamp },
        )
      }
    }
    return { targets, confirmation }
  } catch (error) {
    console.warn(chalk.yellow(`Could not read reports waiting for a confirmation: ${asError(error).message}`))
    return { targets: new Map(), confirmation }
  }
}

/**
 * While the auditor channel works, a confirmation is audited only once another auditor knows that this one took it on
 * (`verifier exchange` tells them). The auditor whose turn it was could otherwise come back and audit the seller too,
 * and one of the two audits be thrown away.
 */
function dropUnannounced(targets: Map<string, Map<string, ConfirmationTarget>>, channel: ChannelView | null, kind: ServiceAuditKind): void {
  if (!channel?.usable) return
  const announced = new Set(channel.announcedTurns.flatMap((turn) => (
    turn.kind === kind ? [reportKey(BigInt(turn.agentId), turn.serviceHash, turn.modelHash)] : []
  )))
  for (const [model, agents] of targets) {
    for (const [agentId, target] of agents) {
      if (announced.has(reportKey(target.agentId, serviceHash(target.service), modelHash(model)))) continue
      agents.delete(agentId)
      console.log(chalk.yellow(`  ${model}: agent ${agentId} is not audited in this run: the other auditors are told first that this one confirms it (\`antseed verifier exchange\`)`))
    }
  }
}

/**
 * Writes what the reference of one of a model's tests decided this run (whether the check applies, why, and the
 * reference's own numbers) beside the model's audits, for the run's report and a dry pass. Never fails the run.
 */
function testReferenceFile(model: string, check: string, record: unknown): unknown {
  return { version: 1, kind: 'antseed-verifier-output-check-reference', model, check, record }
}

async function writeTestReference(directory: string, model: string, check: string, record: unknown): Promise<void> {
  try {
    await writeJsonAtomic(join(directory, `${check}-reference.json`), testReferenceFile(model, check, record), true)
  } catch {
    // The report is best effort.
  }
}

export function printAuditAssignment(
  assignment: AuditAssignment,
  context: { auditorSource?: string; rosters: ReadonlyArray<readonly string[]>; availableModels: readonly string[] },
): void {
  const from = context.auditorSource ? ` (from ${context.auditorSource})` : ''
  console.log(`Assigned models for ${assignment.auditor}${from}, epoch ${assignment.epoch}: ${assignment.models.join(', ') || 'none'}`)
  const confirms = [...new Set(context.rosters.flatMap((auditors) => confirmationAssignments({
    auditors, epoch: assignment.epoch, availableModels: context.availableModels,
  }).get(assignment.auditor) ?? []))]
  const approved = new Set(context.rosters.flat().map((auditor) => auditor.toLowerCase())).size
  console.log(`Confirms DIFFs on: ${confirms.join(', ') || 'none'} (audits sellers whose DIFF on these models waits for a second auditor)`)
  console.log(chalk.dim(
    `  round robin: every model is audited every epoch, split across ${approved} approved auditor(s); `
    + `${context.availableModels.length} model(s), model list ${auditModelListHash(context.availableModels).slice(0, 10)}. `
    + 'See every auditor\'s model with `antseed verifier assignment`.',
  ))
}

export function validateAssignedModeOptions(modelValue: string | undefined, options: RunOptions): void {
  if (!options.auditor) return
  if (modelValue?.trim() || options.all) throw new Error('--auditor runs the assigned models; do not combine it with <model> or --all')
  if (options.resumeRun) throw new Error('--auditor cannot be combined with --resume-run')
}

/**
 * Without `<model>`, `--all` or `--resume-run`, `verifier run` audits the models assigned to the
 * auditor (`--auditor`, `verifier.auditor`, `verifier.keystore`, or the data-dir identity).
 */
export function isAssignedMode(modelValue: string | undefined, options: RunOptions): boolean {
  return Boolean(options.auditor) || (!modelValue?.trim() && !options.all && !options.resumeRun)
}

export interface ResumeCandidate {
  model: string
  peerId: string
  service: string
  auditId: string
  reservationAuditId: string
  evidencePath: string
  evidenceHash: string
  referenceId: string
  queryProfileHash: string
  probeIds: string[]
  exchanges: ProxyAuditEvidenceV1['exchanges']
  /** The test records the earlier attempt finished, carried into the resume (each test runs once per audit chain). */
  records?: StoredCheckRecords
  /** The report the earlier attempt confirmed, if it was a confirmation: only a confirmation of it may carry its records. */
  confirming?: ConfirmationIdentity
}

/**
 * The key a retry's material is kept under: the seller, and the report it was made for when it was a confirmation, so
 * a confirmation of one report never picks up another report's attempt (`materialFor`).
 */
function materialKey(model: string, peerId: string, service: string, confirming?: { checks: readonly string[]; reportedAt?: number } | null): string {
  const base = resumeKey(model, peerId)
  return confirming ? `${base}\u0000${liveReportKey(service, confirming.reportedAt, confirming.checks)}` : base
}

/** Why a resume's reservation is voided when the confirmation it would serve is for another report. */
const OTHER_REPORT_VOID_REASON = 'a confirmation of another report closes this attempt: a new audit is reserved, and the seller is asked the questions again with none of these answers reused'

/** Whether an evidence file is the audit of this seller and service, as its summary says. */
function sameAuditTarget(evidence: ProxyAuditEvidenceV1, result: { peerId: string; service: string }): boolean {
  const target = evidence.target as ProxyAuditEvidenceV1['target'] | undefined
  return target !== undefined && normalized(target.peerId) === normalized(result.peerId) && normalized(target.service) === normalized(result.service)
}

/** The test records an evidence file holds: what a resume or a retry of its audit carries. */
function evidenceRecords(evidence: ProxyAuditEvidenceV1): StoredCheckRecords {
  return Object.fromEntries(recordsOf(evidence).flatMap(({ check, record }) => (record ? [[check.slot, record]] : [])))
}

// FLIPS's key by the evidence directory, as its tests ask for it.
export const flipsMasterFor = (evidenceDir: string, epoch: string): Promise<string> => flipsMasterIn(epochDirectory(evidenceDir, epoch), epoch)

export function normalizeVerifierPeerId(value: string): string {
  const normalized = value.trim().replace(/^0x/i, '').toLowerCase()
  if (!/^[0-9a-f]{40}$/.test(normalized)) {
    throw new Error('peer id must be exactly 40 hexadecimal characters, optionally prefixed with 0x')
  }
  return normalized
}

export function selectVerifierPeer<T extends { peerId: string }>(peers: readonly T[], peerId: string): T {
  const selected = peers.find((peer) => peer.peerId.trim().replace(/^0x/i, '').toLowerCase() === peerId)
  if (!selected) {
    throw new Error(`peer ${peerId} is not present in the buyer proxy's live discovered-peer snapshot`)
  }
  return selected
}

export function filterResumeCandidatesByPeer(
  candidates: ReadonlyMap<string, ResumeCandidate>,
  peerId: string,
): Map<string, ResumeCandidate> {
  return new Map([...candidates].filter(([, candidate]) => (
    candidate.peerId.trim().replace(/^0x/i, '').toLowerCase() === peerId
  )))
}

export function registerVerifierRunCommand(verifier: Command): void {
  const run = verifier
    .command('run [model]')
    .description('Verify live peers for the models assigned to this auditor this epoch (the default), one audited model, or every audited model')
    .option('--all', 'verify every audited model instead of the assigned ones')
    .option('--auditor <address>', 'auditor address to assign models for (default: verifier.auditor, verifier.keystore, or the data-dir identity)')
    .option('--peer <peerId>', 'verify only this discovered seller peer')
    .option('--resume-run <runId>', 'repair only undetermined sellers from a compatible run')
    .option('--fresh', 'ignore this epoch\'s earlier runs and audit the sellers of every open audit window again (a closed window stays closed: its questions may already be public)')
    .option('--ipfs-gateway <url>', 'read other auditors\' evidence only through this HTTP(S) IPFS gateway (default: try ipfs.io, then other public gateways)', parseIpfsGateway)
    .option('--skip-version-check', 'run even if the latest release audits differently from this CLI (its results may not match other auditors)')
  for (const option of RUN_TUNING_OPTIONS) run.option(option.flags, option.description)
  run
    .action(async (modelValue: string | undefined, options: RunOptions, command: Command) => {
      validateAssignedModeOptions(modelValue, options)
      const rounds = maxRunRounds(options)
      const globals = getGlobalOptions(command)
      const evidenceDir = verifierEvidenceDir((await loadConfig(globals.config).catch(() => null))?.verifier, globals.dataDir)
      const recordHealth = shouldRecordRunHealth({ ...options, modelValue, fromWatch: isVerifierWatchChild() })
      let last: VerifierRoundOutcome | null
      const outcomes: VerifierRoundOutcome[] = []
      try {
        last = await runVerifierRounds(rounds, async (round) => {
          const outcome = await runVerifierRound(modelValue, round === 1 ? options : { ...options, fresh: false }, command)
          if (!outcome.epochChanged) outcomes.push(outcome)
          return outcome
        })
      } catch (error) {
        if (recordHealth) await recordRunHealth(evidenceDir, { failedModels: new Map(), depositShortfall: null, error })
        throw error
      }
      if (recordHealth) await recordRunHealth(evidenceDir, runHealthProblems(outcomes))
      const exitCode = runCommandExitCode(last)
      if (exitCode !== 0) process.exitCode = exitCode
      console.log(`Next: antseed verifier submit`)
    })
}

/**
 * Only standard unscoped runs (or child runs spawned by `verifier watch`) update `health.json`,
 * so ad-hoc single-model, `--all`, `--peer`, `--resume-run`, `--no-confirm`, or alternate
 * `--auditor` runs never overwrite watch's shared status or confirmation countdown.
 */
export function shouldRecordRunHealth(input: {
  modelValue?: string
  all?: boolean
  peer?: string
  resumeRun?: string
  confirm?: boolean
  auditor?: string
  fromWatch?: boolean
}): boolean {
  if (input.resumeRun) return false
  if (input.fromWatch) return true
  return !input.modelValue && !input.all && !input.peer?.trim() && !input.auditor?.trim() && input.confirm !== false
}

/**
 * The exit code of `verifier run` after its rounds. The last round decides: a build or an audit that
 * failed in an early round and was finished, or left for its spaced retry, by a later one does not
 * fail the command, and `verifier watch` does not report a finished tick as failed.
 */
export function runCommandExitCode(last: Pick<VerifierRoundOutcome, 'enrollmentFailures' | 'failed'> | null): number {
  return (last?.enrollmentFailures?.size ?? 0) > 0 || last?.failed ? 1 : 0
}

/**
 * Runs up to `maxRounds` rounds. After a round, what is left (failed audits, close calls and
 * models whose fresh-question build failed) is retried in the next round, which re-plans every model
 * and gets another enrollment budget, so a build that ran out of requests or hit a network error
 * continues from its checkpoint. Stops early when nothing is left, a round makes no progress, or the
 * epoch is nearly over.
 */
export async function runVerifierRounds(
  maxRounds: number,
  runRound: (round: number) => Promise<VerifierRoundOutcome>,
  log: (line: string) => void = (line) => console.log(line),
): Promise<VerifierRoundOutcome | null> {
  let previousLeft: number | null = null
  let replannedForNewEpoch = false
  let last: VerifierRoundOutcome | null = null
  for (let round = 1; round <= maxRounds; round += 1) {
    if (round > 1) log(chalk.cyan(`\nRound ${round} of ${maxRounds}: retrying what is left this epoch`))
    // Later rounds continue from the epoch (never --fresh); each round's builds get another
    // enrollment budget, so a bank build that ran out of requests can finish from its checkpoint.
    const outcome = await runRound(round)
    if (outcome.epochChanged) {
      // The round was planned for the previous epoch (assignment, finished sellers, close calls).
      // Models it audited before the change keep their evidence; plan the rest again for the new
      // epoch, once, without using up a round.
      if (replannedForNewEpoch) {
        log(chalk.yellow('The epoch changed again; run `antseed verifier run` again.'))
        break
      }
      replannedForNewEpoch = true
      previousLeft = null
      log(chalk.cyan(`\nThe epoch changed to ${outcome.epochChanged} while fresh questions were built; planning the run again for the new epoch`))
      round -= 1
      continue
    }
    last = outcome
    if (outcome.left === 0) break
    if (round === maxRounds) {
      log(chalk.yellow(`${outcome.left} audit(s), close call(s) or question build(s) still left after ${maxRounds} round(s); run \`antseed verifier run\` again later this epoch to retry them.`))
      break
    }
    if (previousLeft !== null && outcome.left >= previousLeft) {
      log(chalk.yellow(`Round ${round} made no progress (${outcome.left} left); stopping. Run again later this epoch to retry.`))
      break
    }
    if (outcome.secondsLeftInEpoch < MIN_SECONDS_FOR_ANOTHER_ROUND) {
      log(chalk.yellow(`Less than ${MIN_SECONDS_FOR_ANOTHER_ROUND / 60} minutes left in the epoch; stopping so there is time to submit.`))
      break
    }
    previousLeft = outcome.left
  }
  const failedBuilds = [...(last?.enrollmentFailures ?? new Map<string, string>())]
  if (failedBuilds.length > 0) {
    log(chalk.yellow(`Not audited this run (${failedBuilds.length}):`))
    for (const [model, reason] of failedBuilds) log(chalk.yellow(`  - ${model}: ${reason}`))
  }
  return last
}

/** No new round starts (and no audit window opens) with less than this left in the epoch, so there is time to submit. */
export { MIN_SECONDS_FOR_ANOTHER_ROUND }

export function maxRunRounds(options: RunOptions): number {
  if (options.resumeRun) return 1
  const rounds = Number(options.maxRounds ?? String(DEFAULT_MAX_ROUNDS))
  if (!Number.isSafeInteger(rounds) || rounds <= 0) throw new Error('--max-rounds must be a positive integer')
  return rounds
}

/** What a command's rounds say about the verifier: the last one that had a problem or left no failed audit waiting. */
function runHealthProblems(outcomes: readonly VerifierRoundOutcome[]): RunAuditProblems & { failureWaits?: boolean } {
  const rounds = outcomes.map(({ problems, failureWaits }) => ({
    failedModels: problems?.failedModels ?? new Map<string, string>(), depositShortfall: problems?.depositShortfall ?? null, failureWaits,
  }))
  return rounds.reverse().find((round) => !round.failureWaits || round.failedModels.size > 0 || round.depositShortfall !== null)
    ?? { failedModels: new Map(), depositShortfall: null, failureWaits: true }
}

export interface VerifierRoundOutcome {
  /** Audits, close calls and question builds a later round can retry. */
  left: number
  secondsLeftInEpoch: number
  /** Set to the new epoch when it started during a build. Models audited before that keep their evidence. */
  epochChanged?: string
  /** Models that could not be audited this round, usually a failed build, with the reason; retried next round. */
  enrollmentFailures?: Map<string, string>
  /** An audit failed in this round. The command exits with an error when its last round has one. */
  failed?: boolean
  /** What of it the operator has to fix, for the health snapshot. */
  problems?: RunAuditProblems
  /** Nothing was audited, or an audit that failed for more than the seller's own failure waits for its retry: an earlier failure is not over. */
  failureWaits?: boolean
}

/** A seller the DIFF hold (`diff-hold.ts`) keeps out of this run's plan. */
interface HeldSeller {
  peerId: string
  agentId: string
  service: string
  reason: string
}

/** The part of a model's plan that the run status counts. */
type StatusPlan = { targets: readonly unknown[]; skipped: readonly ModelVerificationSkip[] }

/**
 * A dry run's shortened waits (`verifier.testTiming`), or null without them: refused unless the chain RPC (`rpcUrl`,
 * else the config's) is on this machine, as `verifier.testPublication` is, so `run`, `watch` and `submit` stop.
 */
export function verifierTestTiming(config: AntseedConfig, rpcUrl?: string): TestTimingConfig | null {
  const timing = config.verifier?.testTiming
  if (!timing) return null
  return testTimingFor(timing, requireCryptoConfig(config, rpcUrl ? { rpcUrl } : {}).rpcUrl)
}

/** One pass over the epoch's remaining work. Returns how much is still left to retry. */
export async function runVerifierRound(
  modelValue: string | undefined,
  options: RunOptions,
  command: Command,
): Promise<VerifierRoundOutcome> {
      // Per build and round: an unfinished build continues from its checkpoint with another budget,
      // up to its total (see `buildRequestLimits`).
      const enrollmentBudget = enrollmentRequestBudget(options)
      const globalOptions = getGlobalOptions(command)
      const config = await loadConfig(globalOptions.config)
      // An outdated CLI would audit other models, or score them differently, from other auditors.
      await requireCurrentVerifier({
        command: 'run',
        currentVersion: pkg.version,
        skip: options.skipVersionCheck === true,
        strictWhenUnavailable: false,
        warn: (text) => console.warn(chalk.yellow(text)),
      })
      const ruleOverrides = verifierRuleOverrides(config.verifier)
      if (ruleOverrides.length > 0) {
        const text = `this config audits differently from other auditors on the same compat: ${ruleOverrides.join('; ')}`
        if (options.skipVersionCheck !== true) throw new Error(`${text}. Remove these settings, or pass --skip-version-check for a test.`)
        console.warn(chalk.yellow(`Skipping the rule check (--skip-version-check): ${text}.`))
      }
      if (config.verifier?.testModels) {
        console.warn(chalk.yellow(
          `verifier.testModels is set: auditing only ${configuredVerifierModels(config.verifier).join(', ')}. For testing only; other auditors must use the same list.`,
        ))
      }
      // A dry run on a local fork may wait less than the rules (`verifier.testTiming`, refused off a local RPC).
      const testTiming = verifierTestTiming(config)
      if (testTiming) console.warn(chalk.yellow(describeTestTiming(testTiming)))
      const resolveEpoch = async (): Promise<AuditEpochWindow> => {
        const resolved = await resolveAuditEpochWindow(() => auditEpochReader(config))
        if (resolved.warning) console.warn(chalk.yellow(resolved.warning))
        return resolved.window
      }
      const epochWindow = await resolveEpoch()
      const evidenceDir = verifierEvidenceDir(config.verifier, globalOptions.dataDir)
      const recordHealth = shouldRecordRunHealth({ ...options, modelValue, fromWatch: isVerifierWatchChild() })
      // With `watch --no-submit` no submit step reports the epoch before. Before anything below can stop the run, such as
      // the auditor's removal: the next epoch looks back at this one only.
      if (recordHealth && epochWindow.source === 'onchain' && process.env[VERIFIER_WATCH_ENV] === 'no-submit') {
        await warnUnsentPreviousEpoch(evidenceDir, BigInt(epochWindow.epoch), (line) => console.warn(chalk.yellow(line)))
      }
      const clock = chainClock(config)
      let assignedModels: string[] | null = null
      let takenOver: string[] = []
      // Whether the owner has removed this auditor since the epoch started (auditor-approval.ts). Only
      // asked in assigned mode: `verifier run <model>` and `--all` are how an unapproved auditor tries an audit.
      let auditorRemoved: () => Promise<boolean> = async () => false
      // Resolve and validate the live auditor registry on the shared V2 suite before on-chain reads.
      // Assigned runs always require live KBF wiring; manual runs (`<model>`, `--all`) that fell back to UTC-day
      // skip chain checks, and when KBF is detached from the verification registry they keep the on-chain epoch
      // clock while skipping KBF module reads.
      const configuredSuite = runV2Suite(config)
      const assignedMode = isAssignedMode(modelValue, options)
      let kbfModuleAttached = true
      if (configuredSuite && epochWindow.source === 'onchain') {
        if (assignedMode) {
          await configuredSuite.assertWiring()
        } else {
          await configuredSuite.assertRewardsWiring()
          const slotPlusOne = await configuredSuite.registry.moduleSlotPlusOne(configuredSuite.addresses.kbfAuditsV2)
          if (slotPlusOne === 0) {
            kbfModuleAttached = false
            console.warn(chalk.yellow('KBF module is detached from the verification registry; running manual audit without on-chain KBF reads.'))
          } else {
            await configuredSuite.assertWiring()
          }
        }
      }
      if (assignedMode) {
        const suite = requiredV2Suite(config)
        await suite.assertWiring()
        await suite.refreshAuditorRegistry?.()
        const auditor = await resolveAuditorAddress({
          config: config.verifier, dataDir: globalOptions.dataDir, flag: options.auditor,
        })
        const rosters = await loadApprovedAuditors(config, epochWindow)
        const assignment = resolveAssignedAuditModels(config, auditor.address, epochWindow, rosters)
        // Asked again during the run: the contract refuses everything a removed auditor submits, so the run stops
        // before building questions or paying a seller.
        const approvalGate = createAuditorApprovalGate({
          read: () => v2CanAct(suite, auditor.address, BigInt(epochWindow.epoch)),
          warn: (message) => console.warn(chalk.yellow(message)),
        })
        auditorRemoved = async () => (await approvalGate()) === 'revoked'
        if (await auditorRemoved()) throw new Error(auditorRemovedMessage(auditor.address, epochWindow.epoch))
        printAuditAssignment(assignment, {
          auditorSource: describeAuditorSource(auditor.source),
          rosters,
          availableModels: configuredVerifierModels(config.verifier),
        })
        // Liveness: models whose auditor is absent this epoch are audited by a stand-in from halfway on.
        const handovers = await loadRunHandovers({
          config, auditor: auditor.address, epochWindow, rosters, now: await clock(), dataDir: globalOptions.dataDir,
        })
        const own = new Set(assignment.models.map((model) => model.toLowerCase()))
        const standIns = handovers.map((entry) => entry.model).filter((model) => !own.has(model.toLowerCase()))
        // A stand-in that has begun goes on, or it and an assigned auditor that comes back would both leave the model out.
        const begun = new Set((await listAuditWindows(evidenceDir, epochWindow.epoch)).filter(({ state }) => state === 'open').map(({ model }) => model.toLowerCase()))
        takenOver = await takenOverModels(
          { config, auditor: auditor.address, epochWindow, dataDir: globalOptions.dataDir },
          [...assignment.models, ...standIns.filter((model) => !begun.has(model.toLowerCase()))],
        )
        for (const entry of handovers) if (!takenOver.includes(entry.model)) console.log(chalk.cyan(`Stand-in: ${describeHandover(entry)}`))
        for (const model of takenOver) console.log(chalk.cyan(`Leaving ${model} out: another auditor took it over and is auditing it`))
        assignedModels = [...assignment.models, ...standIns].filter((model) => !takenOver.includes(model))
      }
      const selectedPeerId = options.peer ? normalizeVerifierPeerId(options.peer) : null
      const banksDir = config.verifier?.banksDir ?? join(globalOptions.dataDir, 'verifier', 'banks')
      const requestedResumeManifest = options.resumeRun
        ? await readVerifierRunManifest(evidenceDir, options.resumeRun)
        : null
      const requestedModels = assignedModels ?? resolveRunModels(config.verifier, modelValue, options.all === true, requestedResumeManifest)
      if (assignedModels) {
        // A stand-in keeps a model while its audit window is open, also after the 75 % stage names the
        // next stand-in: its sellers' retries finish and the window is submitted instead of stranded.
        for (const window of await listAuditWindows(evidenceDir, epochWindow.epoch)) {
          if (window.state !== 'open' || [...requestedModels, ...takenOver].some((model) => model.toLowerCase() === window.model.toLowerCase())) continue
          requestedModels.push(window.model)
          console.log(chalk.cyan(`Keeping ${window.model}: its audit window from an earlier hand-over is still open`))
        }
      }
      // Never a third opinion (third-opinion.ts): a seller another auditor has already judged this epoch
      // is not audited again, unless the planner makes it a confirmation. Read once per run.
      let othersOpinions: ReadonlyArray<ReadonlyMap<string, ReadonlyMap<string, OtherOpinion>>> = []
      if (epochWindow.source === 'onchain' && kbfModuleAttached && !requestedResumeManifest) {
        let suite: VerificationV2Suite | null = null
        let me = ''
        try {
          suite = requiredV2Suite(config)
          me = (await resolveAuditorAddress({ config: config.verifier, dataDir: globalOptions.dataDir, flag: options.auditor })).address
        } catch (error) {
          // No verification contracts or auditor identity configured: nothing this run audits can be submitted.
          suite = null
          console.warn(chalk.yellow(`Could not read other auditors' reports this epoch: ${asError(error).message}`))
        }
        if (suite) {
          try {
            // The sources keep the auditor registry they are made with, so the live one is read first.
            await suite.refreshAuditorRegistry?.()
            const { sources } = await sharedReportSources({ config, epochWindow, dataDir: globalOptions.dataDir, auditor: me })
            othersOpinions = await loadOthersOpinions(sources, me, BigInt(epochWindow.epoch), epochWindow.startedAt)
          } catch (error) {
            // Going on without them would pay sellers another auditor already judged, whose results
            // `submit` then drops. Stop the round instead: the next tick reads them again.
            throw new Error(
              `could not read other auditors' reports this epoch (${asError(error).message}), so nothing was audited: `
              + 'a seller another auditor already judged would be paid for and its result left out at submit. `verifier watch` tries again at its next tick.',
              { cause: error },
            )
          }
        }
      }
      // The DIFF hold (diff-hold.ts): a seller whose DIFF was recorded in the last `verifier.diffHoldEpochs`
      // epochs is not audited, so nothing clears the DIFF before then. Read for the planned sellers only.
      const holdEpochs = config.verifier?.diffHoldEpochs ?? DIFF_HOLD_EPOCHS
      let holds: DiffHolds | null = null
      if (epochWindow.source === 'onchain' && kbfModuleAttached && holdEpochs > 0) {
        try {
          const holdClient = modelReportReader(config, epochWindow, globalOptions.dataDir)
          holds = diffHolds({
            epoch: BigInt(epochWindow.epoch),
            holdEpochs,
            reader: { serviceStatusByHash: (agentId, service) => holdClient.serviceStatusByHash(agentId, service) },
          })
        } catch (error) {
          // No verification contracts configured: nothing this run audits can be submitted, so nothing can clear a DIFF.
          console.warn(chalk.yellow(`Could not read recent DIFFs: ${asError(error).message}`))
        }
      }
      // A seller of this auditor's own operator is not audited: the contract leaves its result out (`isOwnAgent`), so it
      // would be paid for nothing. Without an auditor identity nothing this run audits can be submitted anyway.
      let ownSellersOf: ((agentIds: readonly bigint[]) => Promise<Set<bigint>>) | null = null
      if (configuredSuite && epochWindow.source === 'onchain' && kbfModuleAttached) {
        const me = await (async () => resolveAuditorAddress({ config: config.verifier, dataDir: globalOptions.dataDir, flag: options.auditor }))()
          .then((auditor) => auditor.address, () => null)
        const known = new Map<bigint, boolean>()
        const epoch = BigInt(epochWindow.epoch)
        if (me !== null) {
          ownSellersOf = async (agentIds) => {
            const unread = agentIds.filter((agentId) => !known.has(agentId))
            if (unread.length > 0) {
              const own = await ownAgents(configuredSuite, epoch, unread, me, await configuredSuite.auditorRegistry.payoutOfAt(me, epoch))
              for (const agentId of unread) known.set(agentId, own.has(agentId))
            }
            return new Set(agentIds.filter((agentId) => known.get(agentId)))
          }
        }
      }
      const judgedByOthers = new Map<string, number>()
      // Verdicts other auditors reported this epoch that still need more auditors: their sellers
      // are audited here too, as the same model, on this auditor's own probes.
      const configuredModels = configuredVerifierModels(config.verifier)
      const confirmationModels = assignedModels ? configuredModels : requestedModels
      const scanNow = requestedResumeManifest || options.confirm === false || !kbfModuleAttached
        ? null
        : { nowSec: await clock(), observedAt: Date.now() }
      const { targets: confirmations, confirmation } = scanNow === null
        ? { targets: new Map<string, Map<string, ConfirmationTarget>>(), confirmation: undefined }
        : await loadRunConfirmations({
          config, dataDir: globalOptions.dataDir, auditorFlag: options.auditor, epochWindow,
          now: scanNow.nowSec, observedAt: scanNow.observedAt, testTiming,
          ipfsGateway: options.ipfsGateway,
          // An explicit model run confirms only that model's reports; the assigned run confirms
          // every audited model's it is responsible for.
          models: confirmationModels,
        })
      if (recordHealth && epochWindow.source === 'onchain') {
        await updateVerifierHealth(evidenceDir, (current) => {
          const lost = current.submit?.unsentPreviousEpoch
          const clearExpiredLost = lost != null && lostEpochNoticeExpired(lost.epoch, epochWindow.epoch)
          return {
            epoch: epochHealth(current.epoch, { epoch: epochWindow.epoch, endsAt: epochWindow.endsAt, confirmation }),
            ...(clearExpiredLost && current.submit ? { submit: { ...current.submit, unsentPreviousEpoch: null } } : {}),
          }
        })
      }
      // Models outside this run's own models are audited only for the sellers awaiting a confirmation. One whose
      // confirmations all have to wait (`attachFirstFlags`) has no work now.
      const confirmationOnly = new Map<string, Map<string, ConfirmationTarget>>([...confirmations].filter(([model, agents]) => (
        agents.size > 0 && !requestedModels.some((entry) => entry.toLowerCase() === model.toLowerCase())
      )))
      const models = [...requestedModels, ...confirmationOnly.keys()]
      if (models.length === 0) {
        console.log(confirmations.size > 0
          ? `Nothing to audit now: this auditor's confirmation on ${[...confirmations.keys()].join(', ')} has to wait (see above); a later run audits it.`
          : 'No model is assigned to this auditor this epoch (more approved auditors than models) and no report waits for a confirmation; nothing to audit.')
        await noteProgress(evidenceDir)
        return { left: 0, secondsLeftInEpoch: Infinity, failureWaits: true }
      }
      const confirmationFor = (model: string, peer: { onChainAgentId?: number | bigint | string | null }) => (
        peer.onChainAgentId != null ? confirmations.get(model)?.get(String(peer.onChainAgentId)) : undefined
      )
      // Audit windows (`audit-window.ts`): a model's first run this epoch opens its window and fixes its
      // sellers; later runs only finish those sellers, and a closed window audits nobody new. Only
      // confirmations are audited outside windows. No window opens late in the epoch, and a build or
      // a wait for an audit slot can run into that time, so each lane reads the clock again.
      const windowsOpenable = !options.peer && !options.resumeRun
      const pastCutoff = async (): Promise<boolean> => epochWindow.endsAt - await clock() < MIN_SECONDS_FOR_ANOTHER_ROUND
      let lateInEpoch = await pastCutoff()
      const readLateInEpoch = async (): Promise<boolean> => {
        if (await pastCutoff()) lateInEpoch = true
        return lateInEpoch
      }
      const auditWindows = new Map<string, AuditWindowV1 | null>()
      /** Models whose window waits for the buyer to find their sellers (`auditWindowWait`): only their confirmations are audited. */
      const modelsAwaitingSellers = new Set<string>()
      const auditsPeer = (model: string, peer: { peerId: string; onChainAgentId?: number | bigint | string | null }): boolean => {
        if (confirmationFor(model, peer) !== undefined) return true
        if (confirmationOnly.has(model)) return false
        const window = auditWindows.get(model)
        if (window) return window.state === 'open' && windowIncludesSeller(window, peer.peerId)
        return !lateInEpoch && !modelsAwaitingSellers.has(model)
      }
      const runLock = await acquirePidFileLock(verifierRunLockPath(evidenceDir))
      let responseAuthReader: Awaited<ReturnType<typeof openResponseAuthReader>> | null = null
      // The buyer's spend feed, read-only: the billing check compares payments with signed usage. Null without one.
      let spendReader: RequestSpendReader | null = null
      let status: VerifierStatusV1 | null = null
      let runProgress: VerifierRunProgress | null = null
      const enrollmentFailures = new Map<string, string>()
      const auditProblems: RunAuditProblems = { failedModels: new Map(), depositShortfall: null }
      const recordEnrollmentFailure = (model: string, failure: unknown): void => {
        const localReason = typeof failure === 'string' ? failure : asError(failure).message
        enrollmentFailures.set(model, localReason)
        auditProblems.failedModels.set(model, healthReason(failure, 'it could not be audited'))
      }
      const submittableModels = new Set<string>()
      // Asked again before every paid step, so a removal during a run stops it within a minute or so
      // instead of at the next tick. Said once.
      let removalAnnounced = false
      const stopIfAuditorRemoved = async (): Promise<boolean> => {
        if (!(await auditorRemoved())) return false
        if (!removalAnnounced) {
          removalAnnounced = true
          const text = chalk.yellow('This auditor was removed as an approved auditor during the run: no further question build or seller audit is started, and nothing more can be submitted.')
          if (runProgress) runProgress.above(() => console.warn(text))
          else console.warn(text)
        }
        return true
      }
      try {
        const epoch = epochWindow.epoch
        if (requestedResumeManifest && requestedResumeManifest.epoch !== epoch) {
          throw new Error(
            `resume run ${requestedResumeManifest.runId} belongs to epoch ${requestedResumeManifest.epoch}; current epoch is ${epoch}`,
          )
        }
        // Windows close here, after a look at the buyer's peers: a seller that stopped listing a model
        // must not hold its window, and one that came back must be seen before its window closes.
        // A buyer that can't be read decides nothing, and fails the run further down.
        // Probed once per run before retry give-up, planning, enrollment, and billing screen creation.
        const peerList = await loadBuyerProxySnapshot(globalOptions.dataDir).catch(() => null)
        // Close calls this epoch's earlier runs left waiting for their extra questions (read once across the epoch
        // so epoch-wide retry give-up decisions always see every unpublished pending extension, even under --fresh).
        const giveUpEpochPendingExtensions = await loadPendingExtensions(evidenceDir, epoch, models)
        const publishedCloseCalls = await publishedCloseCallsOf(giveUpEpochPendingExtensions, { banksDir, epoch })
        const giveUpVerifiedPendingExtensions = (config.verifier?.closeCallExtensions ?? 2) > 0
          ? new Map([...giveUpEpochPendingExtensions].filter(([key]) => !publishedCloseCalls.has(key)))
          : new Map<string, PendingExtension>()
        const verifiedPendingExtensions = options.fresh
          ? new Map<string, PendingExtension>()
          : giveUpVerifiedPendingExtensions
        // Each audited model is audited only at or below its genuine price: the highest price any
        // OpenRouter provider charges for it. Sellers above it are skipped, so they never get a request,
        // and their retries are given up below rather than holding the model's window.
        const priceCaps = await resolveAuditPriceCaps(
          config.verifier, models, () => loadVerifierModelCatalog(config.verifier),
          (upstreamModel) => loadHighestEndpointPrice(config.verifier, upstreamModel),
        )
        // The limits the running buyer enforces; a buyer from an older build doesn't record them,
        // so this config's buyer settings stand in.
        const configBuyer = resolveEffectiveBuyerConfig({ config })
        const priceCapOf = (model: string) => priceCaps.caps.get(model)
          ?? [...priceCaps.caps].find(([name]) => normalized(name) === normalized(model))?.[1]
        // A stored close call may continue as a question-only extension only when extensions are active, its extra
        // questions have not been published, and it still answers the live report (if any): another report's, a first
        // look's, or a stale close call must run a fresh full audit instead.
        const usableExtensionFor = (
          model: string,
          result: ModelVerificationTargetResult | null | undefined,
          live: ConfirmationTarget | undefined,
          allowFresh = false,
        ): boolean => {
          if (!result || (!allowFresh && options.fresh) || (config.verifier?.closeCallExtensions ?? 2) <= 0) return false
          if (publishedCloseCalls.has(pendingExtensionKey(model, result.peerId))) return false
          const liveIdentity: ConfirmationIdentity | null = live?.firstChecks
            ? { checks: live.firstChecks, ...(live.firstReportedAt !== undefined ? { reportedAt: live.firstReportedAt } : {}) }
            : null
          if (!liveIdentity) return true
          const waitingIdentity = summaryConfirming(result) ?? null
          return waitingIdentity !== null
            && sameConfirmation(waitingIdentity, liveIdentity)
            && isFreshConfirmation(earliestSetTime(result), liveIdentity.reportedAt!, testTiming)
        }
        // Only an explicit --resume-run limits the run to repairs.
        const resumeSourceRunId = requestedResumeManifest?.runId ?? null
        const resumeOnly = resumeSourceRunId !== null
        // A seller's retry material for the report waiting for it now, or its first look's when none waits. A repair
        // (--resume-run) reads no waiting reports: it takes the seller's attempt whatever report it was for.
        const materialFor = <T>(
          map: ReadonlyMap<string, T>,
          model: string,
          peer: PeerInfo,
          cellReport?: string | null,
        ): T | undefined => {
          const base = resumeKey(model, peer.peerId)
          if (cellReport !== undefined) {
            return cellReport === null ? map.get(base) : map.get(`${base}\u0000${cellReport}`)
          }
          const live = confirmationFor(model, peer)
          if (live?.firstChecks) return map.get(`${base}\u0000${liveReportKey(live.service, live.firstReportedAt, live.firstChecks)}`)
          return map.get(base) ?? (resumeOnly ? [...map].find(([key]) => key.startsWith(`${base}\u0000`))?.[1] : undefined)
        }
        // Load epoch-wide retry material whenever give-up can run or in a normal epoch run, keeping epoch-wide give-up
        // classification separate from a targeted `--resume-run` or `--fresh` execution plan so repairing one manifest
        // never gives up another manifest's retained-billing retry.
        const needEpochRetryMaterial = peerList !== null || (!options.fresh && !requestedResumeManifest)
        const giveUpEpochState: EpochState | null = needEpochRetryMaterial
          ? await loadEpochState(evidenceDir, epoch, testTiming)
          : null
        const epochDiscoveredResumeCandidates = giveUpEpochState
          ? new Map<string, ResumeCandidate>([
            ...(await loadEpochRetryCandidates(giveUpEpochState, models, { includeGivenUp: true })),
            ...(await loadInterruptedResumeCandidates(evidenceDir, epoch, models, giveUpEpochState)),
          ])
          : new Map<string, ResumeCandidate>()
        const keyedEpochResumeCandidates = new Map([...epochDiscoveredResumeCandidates.values()].map((candidate) => [
          materialKey(candidate.model, candidate.peerId, candidate.service, candidate.confirming), candidate,
        ] as const))
        const giveUpCompatibleResumeCandidates = keyedEpochResumeCandidates.size > 0
          ? await keepCompatibleResumeCandidates({
            candidates: keyedEpochResumeCandidates, banksDir, config: config.verifier, epoch,
          })
          : new Map<string, ResumeCandidate>()
        const giveUpCarriedTestsByKey = giveUpEpochState
          ? await loadEpochCarriedTests(giveUpEpochState, models, { includeGivenUp: true })
          : new Map<string, CarriedTests>()
        // Execution-plan resume candidates and carried tests: reuse the epoch-wide maps in normal runs; scope strictly
        // to the selected manifest under `--resume-run`, or keep empty under `--fresh`.
        let allCompatibleResumeCandidates: Map<string, ResumeCandidate>
        let allCarriedTestsByKey: Map<string, CarriedTests>
        if (requestedResumeManifest) {
          const manifestCandidates = await loadResumeCandidates(requestedResumeManifest, models)
          const keyedManifestCandidates = new Map([...manifestCandidates.values()].map((candidate) => [
            materialKey(candidate.model, candidate.peerId, candidate.service, candidate.confirming), candidate,
          ] as const))
          allCompatibleResumeCandidates = await filterCompatibleResumeCandidates({
            candidates: selectedPeerId ? filterResumeCandidatesByPeer(keyedManifestCandidates, selectedPeerId) : keyedManifestCandidates,
            banksDir, config: config.verifier, epoch, strict: true,
          })
          allCarriedTestsByKey = await loadManifestCarriedTests(requestedResumeManifest, models)
        } else if (options.fresh) {
          allCompatibleResumeCandidates = new Map()
          allCarriedTestsByKey = new Map()
        } else {
          allCompatibleResumeCandidates = giveUpCompatibleResumeCandidates
          allCarriedTestsByKey = giveUpCarriedTestsByKey
        }
        // Shared remaining-work predicate across retry give-up, planning, and enrollment:
        // returns `{ service, work }` when NO native billing probe will be dispatched on that exact service
        // (either a usable close-call extension or a compatible, fresh retained billing record), or null when
        // billing probes still remain and the native billing price gate must be enforced.
        const noBillingWorkFor = (
          model: string,
          peer: PeerInfo,
          extensions: ReadonlyMap<string, PendingExtension>,
          resumes: ReadonlyMap<string, ResumeCandidate>,
          carried: ReadonlyMap<string, CarriedTests>,
          scope?: { cellReport?: string | null; epochWide?: boolean },
        ): { service: string; work: Exclude<VerificationTargetWork, 'full'> } | null => {
          const live = confirmationFor(model, peer)
          const waitingExtension = extensions.get(pendingExtensionKey(model, peer.peerId))
          if (waitingExtension && usableExtensionFor(model, waitingExtension.result, live, scope?.epochWide === true)) {
            return { service: waitingExtension.result.service, work: 'extension' }
          }
          const resumeCandidate = materialFor(resumes, model, peer, scope?.cellReport)
          const carriedTests = materialFor(carried, model, peer, scope?.cellReport)
          const source = resumeCandidate
            ? { service: resumeCandidate.service, records: resumeCandidate.records ?? {}, confirming: resumeCandidate.confirming ?? null }
            : carriedTests
              ? { service: carriedTests.service, records: carriedTests.records, confirming: carriedTests.confirming }
              : null
          if (!source) return null
          const confirmingChecks = live?.firstChecks && normalized(live.service) === normalized(source.service)
            ? live.firstChecks
            : null
          const confirmingIdentity: ConfirmationIdentity | null = confirmingChecks
            ? { checks: confirmingChecks, ...(live?.firstReportedAt !== undefined ? { reportedAt: live.firstReportedAt } : {}) }
            : (resumeOnly || scope?.cellReport != null) ? source.confirming : null
          const freshForReport = (at: number | null): boolean => (
            confirmingIdentity?.reportedAt !== undefined && isFreshConfirmation(at, confirmingIdentity.reportedAt, testTiming)
          )
          const retained = resumeMaterialFor(
            { exchanges: [], records: source.records, confirming: source.confirming },
            confirmingIdentity,
            freshForReport,
          ).records
          return retainsBillingRecord(retained) ? { service: source.service, work: 'no-billing' } : null
        }
        if (peerList) {
          await updateRetryGiveUps({
            evidenceDir, epoch, peers: peerList.peers, publishedCloseCalls, timing: testTiming,
            servicesFor: (cell, peer) => {
              const confirmation = confirmationFor(cell.model, peer)
              return [
                ...verifierModelServices(config.verifier, cell.model),
                ...(cell.result ? [cell.result.service] : []),
                ...(confirmation ? [confirmation.service] : []),
              ]
            },
            // The planner below skips such a seller, so nothing would ever audit it again.
            refusal: (cell, peer, services) => {
              const priceCap = priceCapOf(cell.model)
              if (!priceCap) return null
              const basePolicy: VerificationTargetPolicy = {
                minReputation: peerList.settings?.minPeerReputation ?? configBuyer.minPeerReputation,
                priceCap,
                billingEnabled: config.verifier?.billing,
              }
              // Apply the native billing price cap only when billing probes still remain for this cell, using
              // epoch-wide retry material independent of any targeted `--resume-run` or `--fresh` selection.
              const noBilling = noBillingWorkFor(
                cell.model,
                peer,
                cell.state === 'pending_extension' ? giveUpVerifiedPendingExtensions : new Map(),
                giveUpCompatibleResumeCandidates,
                giveUpCarriedTestsByKey,
                { cellReport: cell.confirmationReport ?? null, epochWide: true },
              )
              const eligibility = classifyScheduledTarget(peer, noBilling?.service, () => services, basePolicy, noBilling?.work)
              return eligibility.eligible || eligibility.code === 'model_not_advertised' ? null : eligibility.reason
            },
          })
        }
        await closeFinishedWindowsRecovering({
          evidenceDir, epoch, state: await loadEpochState(evidenceDir, epoch, testTiming), secondsLeftInEpoch: epochWindow.endsAt - await clock(),
          timing: testTiming,
        })
        for (const model of models) {
          if (!confirmationOnly.has(model)) auditWindows.set(model, await readAuditWindow(evidenceDir, epoch, model).catch(async (error: unknown) => {
            if (!(error instanceof DamagedFileError)) throw error
            // Opened again below with the sellers of now; what is audited already stays audited.
            console.warn(chalk.yellow(`The audit window of ${model} was damaged and is opened again (kept as ${await moveDamagedAside(error.path)})`))
            return null
          }))
        }
        if (lateInEpoch && [...auditWindows.values()].some((window) => window === null)) {
          console.log(chalk.yellow(
            `Less than ${MIN_SECONDS_FOR_ANOTHER_ROUND / 60} minutes left in the epoch: models not audited yet this epoch wait for the next one.`,
          ))
        }
        // Everything this epoch's earlier runs settled: finished sellers are skipped, the rest are
        // retried, extended or audited for the first time. `--fresh` and `--resume-run` ignore it.
        const epochState: EpochState | null = options.fresh || requestedResumeManifest
          ? null
          : await loadEpochState(evidenceDir, epoch, testTiming)
        // When each confirmation result's audit finished, from its verified evidence: the planner orders it against
        // this auditor's own report as submit does, and a result without readable evidence answers nothing.
        const reportCellFinishedAt = new Map<EpochCell, number>()
        for (const cell of epochState?.reportCells?.values() ?? []) {
          if (!cell.result) continue
          const finished = await auditFinishedAt(cell.result)
          if (finished !== null) reportCellFinishedAt.set(cell, finished)
        }
        // The same for a first look that may have to be newer than this auditor's own report to answer a waiting one.
        const firstLookFinishedAt = new Map<EpochCell, number>()
        for (const cell of (epochState?.ordinaryCells ?? epochState?.cells)?.values() ?? []) {
          const reported = [...confirmations.get(cell.model)?.values() ?? []].some((target) => !target.firstChecks && target.ownReportedAt !== null)
          const finished = reported && cell.result ? await auditFinishedAt(cell.result) : null
          if (finished !== null) firstLookFinishedAt.set(cell, finished)
        }
        // A report's result whose evidence cannot be read is unusable, whatever the attempts.
        const unusableReportResult = (cell: EpochCell): boolean => (
          cell.confirmationReport !== undefined && cell.result !== null && !reportCellFinishedAt.has(cell)
        )
        // Its attempts are used up by the seller's limit or, for a cause of the auditor's own making, by the auditor's:
        // it is not audited again every spacing.
        const reportAttemptsUsed = (cell: EpochCell): boolean => (
          cell.attempts >= CONFIRMATION_ATTEMPTS || (unusableReportResult(cell) && cell.auditorAttempts >= AUDITOR_FAILURE_ATTEMPTS)
        )
        // A first look whose evidence cannot be read, has no valid date or was written before the all-tests format:
        // submit leaves it out, so its SAME or DIFF would go unsent all epoch. It is audited again within the ordinary
        // attempts, and one written before the all-tests format once beyond them, while its window is open.
        const recovering = new Set((await recoveringFirstLooks(epochState, testTiming)).values())
        // With the ordinary retry spacing: a re-audit minutes later counts as the same attempt.
        const planNow = await clock()
        const sellerRetrySpacing = testTiming?.sellerRetrySpacingSeconds ?? SELLER_RETRY_SPACING_SECONDS
        const unusableFirstLook = (cell: EpochCell): boolean => (
          recovering.has(cell) && (cell.lastAttemptAt === null || cell.lastAttemptAt + sellerRetrySpacing <= planNow)
        )
        // A cell whose confirmation attempts were for another report than the one waiting now is no history of this
        // one: its attempts, cooldown and result neither answer nor hold back the live report.
        // A seller with a report waiting for this auditor is planned by that report's own cell (its result, attempts and
        // spacing, starting at zero); any other seller by its first looks. Another report's cell never answers or holds it.
        const epochCellFor = (model: string, peer: { peerId: string; onChainAgentId?: number | bigint | string | null }): EpochCell | undefined => {
          const live = confirmationFor(model, peer)
          if (live?.firstChecks) {
            const report = liveReportKey(live.service, live.firstReportedAt, live.firstChecks)
            return epochState?.reportCells?.get(reportCellKey(model, peer.peerId, report))
              ?? (epochState ? sharedConfirmationCell(epochState, model, peer.peerId, live) : undefined)
          }
          return (epochState?.ordinaryCells ?? epochState?.cells)?.get(epochCellKey(model, peer.peerId))
        }
        const isDone = (model: string, peer: PeerInfo): boolean => {
          const cell = epochCellFor(model, peer)
          // A report's unusable result whose attempts are used up is done whatever its action: one blamed on the auditor
          // stays 'retry' in the plan, where only the seller's attempts finish a report.
          if (cell?.confirmationReport !== undefined && unusableReportResult(cell) && reportAttemptsUsed(cell)) return true
          return cell?.action === 'done' && !unusableFirstLook(cell)
        }
        // A seller this epoch already finished is audited again when a confirmation assigned to this
        // auditor is still open for it: its finished result is for another service, or it was
        // submitted in a report round the contract no longer counts.
        const openConfirmationFor = (model: string, peer: PeerInfo): ConfirmationTarget | undefined => {
          const confirmation = confirmationFor(model, peer)
          if (!confirmation) return undefined
          const cell = epochCellFor(model, peer)
          if (!confirmation.firstChecks) return firstLookAnswersConfirmation(confirmation, cell, cell && firstLookFinishedAt.get(cell)) ? undefined : confirmation
          // A report whose attempts are used up without a result to send (failures, runtime skips) is finished: nothing
          // is sent for it, and the seller is not audited for it again.
          // Only the seller's own attempts finish it: the auditor's failures never do.
          // A result whose evidence cannot be read is kept for diagnosis but is no usable result: the seller's later
          // failures and skips count toward this stop as for a cell with no result.
          // An unusable result is capped whatever its action: one blamed on the auditor stays 'retry' in the plan (only the
          // seller's attempts finish a report there), so its own cap of auditor attempts is applied here.
          if (cell?.confirmationReport !== undefined && ((cell.action === 'done' && !cell.result) || unusableReportResult(cell))
            && reportAttemptsUsed(cell)) return undefined
          // When its audit finished, read from its verified evidence as submit reads it. A result whose evidence cannot
          // be read or verified (a missing extra set, say) answers nothing: submit would refuse it, so the report is
          // audited again.
          const completedAt = cell?.result ? reportCellFinishedAt.get(cell) : undefined
          // Only a result made for this report answers it: one that names no report (a first look, or a summary from
          // before reports were named) answers none, and the seller is audited for it.
          const local = cell?.result && completedAt !== undefined && cell.confirmationReport !== undefined
            ? {
              service: cell.result.service,
              completedAt,
              // Fresh by every set the result pools, as submit reads it.
              firstRequestAt: earliestSetTime(cell.result),
              decided: localConfirmationDecision(cell.result, cell.action === 'done'),
              flagged: flaggedSummaryChecks(cell.result),
            }
            : null
          return localResultAnswersConfirmation(confirmation, local, testTiming) ? undefined : confirmation
        }
        // A seller both contracts wait for on two services is audited on the second once the first has its answer, so a
        // confirmation this auditor already made, held or not, never keeps the other contract's waiting all epoch.
        const takeNextConfirmation = (model: string, peer: PeerInfo, peers: readonly PeerInfo[], snapshot: typeof proxy): void => {
          const confirmation = confirmationFor(model, peer)
          if (!confirmation?.next) return
          const agentId = String(peer.onChainAgentId)
          confirmations.get(model)!.set(agentId, openConfirmationFor(model, peer) === undefined
            ? confirmation.next
            : auditableConfirmation(confirmation, (service) => peers.some((other) => (
              String(other.onChainAgentId) === agentId && classifyRunTarget(model, other, () => [service], snapshot).eligible
            ))))
        }
        // When a confirmation's UNDETERMINED held for another audit may be audited again, or null when
        // the seller has none: attempts are spaced, so one seller outage does not use them all up.
        const confirmationRecheckDueAt = (model: string, peer: PeerInfo): number | null => {
          const cell = epochCellFor(model, peer)
          // A report's result without usable evidence is audited again with the same spacing as an undecided one.
          if (!cell || (!heldForConfirmationRecheck(cell) && !(unusableReportResult(cell) && !reportAttemptsUsed(cell)))) return null
          // From the cell's last attempt (a later failure included), not from the run of its older result.
          const recheckSpacing = testTiming?.confirmationRecheckSpacingSeconds ?? CONFIRMATION_RECHECK_SPACING_SECONDS
          if (cell.lastAttemptAt !== null) return cell.lastAttemptAt + recheckSpacing
          const completedAt = epochState?.manifests.find((manifest) => manifest.runId === cell.runId)?.completedAt
          return completedAt ? Date.parse(completedAt) / 1_000 + recheckSpacing : null
        }
        const finished = (model: string, peer: PeerInfo): boolean => (
          isDone(model, peer) && openConfirmationFor(model, peer) === undefined
        )
        // The service names a seller is audited under. A confirmation is only answered by a report on
        // the service it waits on: confirmation-only work and the re-audit of a finished seller try
        // that service alone, and stay waiting when it is not eligible.
        const targetServicesFor = (model: string, peer: PeerInfo, resumeService?: string): string[] => {
          const configured = verifierModelServices(config.verifier, model)
          if (resumeService) return [resumeService.toLowerCase(), ...configured]
          const confirmation = openConfirmationFor(model, peer)
          if (!confirmation) return configured
          if (confirmationOnly.has(model) || isDone(model, peer)) return [confirmation.service]
          return [confirmation.service, ...configured]
        }
        // Reuse the validated resume candidates and carried tests loaded above (scoped to `--peer` when given).
        const resumeCandidates = selectedPeerId
          ? filterResumeCandidatesByPeer(allCompatibleResumeCandidates, selectedPeerId)
          : allCompatibleResumeCandidates
        const carriedTestsByKey = allCarriedTestsByKey
        // Close calls whose extra questions could not be asked in earlier runs this epoch: finished
        // here without repeating the first check. --fresh audits those sellers from the start instead.
        const pendingExtensions = new Map(verifiedPendingExtensions)
        if (selectedPeerId) {
          for (const [key, entry] of pendingExtensions) {
            if (entry.result.peerId.trim().replace(/^0x/i, '').toLowerCase() !== selectedPeerId) pendingExtensions.delete(key)
          }
        }
        let runModels = resumeOnly
          ? models.filter((model) => [...resumeCandidates.values(), ...pendingExtensions.values()]
            .some((candidate) => candidate.model.toLowerCase() === model.toLowerCase()))
          : models
        if (resumeOnly && runModels.length === 0) {
          const peerSuffix = selectedPeerId ? ` and peer ${selectedPeerId}` : ''
          throw new Error(`resume run ${resumeSourceRunId} has no undetermined audits for the selected models${peerSuffix}`)
        }
        const proxy = peerList ?? await loadBuyerProxySnapshot(globalOptions.dataDir)
        const buyerLimits = {
          minPeerReputation: proxy.settings?.minPeerReputation ?? configBuyer.minPeerReputation,
          maxPricing: proxy.settings?.maxPricing ?? configBuyer.maxPricing.defaults,
          reported: proxy.settings?.maxPricing != null,
        }
        const selectedPeers = selectedPeerId
          ? [selectVerifierPeer(proxy.peers, selectedPeerId)]
          : proxy.peers
        // The price caps resolved above, for this run's models.
        const unpriced = [...priceCaps.unpriced].filter(([model]) => runModels.includes(model))
        for (const [model, reason] of unpriced) {
          console.warn(chalk.yellow(`SKIPPED ${model}: ${reason}`))
        }
        // A model skipped for want of a price fails the round, and so the command if it is still skipped in the last.
        const skippedUnpriced = unpriced.length > 0
        for (const [model] of unpriced) auditProblems.failedModels.set(model, 'it has no reference price')
        runModels = runModels.filter((model) => priceCaps.caps.has(model))
        if (runModels.length === 0) throw new Error('no audited model has a reference price; see the warnings above')
        // Audit requests go through the running buyer, which refuses sellers above its own cap.
        // Its caps must be at or above every audited model's reference price, or sellers the audit
        // allows would be refused and end UNDETERMINED on our side: stop before any request.
        const buyerCapShortfalls = runModels.flatMap((model) => {
          const shortfall = buyerCapShortfall(buyerLimits.maxPricing, priceCaps.caps.get(model)!)
          return shortfall ? [shortfall] : []
        })
        if (buyerCapShortfalls.length > 0) {
          const needed = requiredBuyerCap(runModels.map((model) => priceCaps.caps.get(model)!))
          throw new Error(
            `the ${buyerLimits.reported ? 'running' : 'configured'} buyer would refuse sellers priced at or below the reference:\n`
            + buyerCapShortfalls.map((line) => `  - ${line}`).join('\n')
            + `\nSet buyer.maxPricing.defaults to at least input ${needed.input}, output ${needed.output}`
            + ' (and cachedInputUsdPerMillion, if set, to at least the input value) and restart the buyer.',
          )
        }
        const targetPolicyFor = (model: string, snapshot: typeof proxy = proxy): VerificationTargetPolicy => ({
          minReputation: snapshot.settings?.minPeerReputation ?? configBuyer.minPeerReputation,
          priceCap: priceCaps.caps.get(model)!,
          billingEnabled: config.verifier?.billing,
        })
        const classifyRunTarget = (
          model: string,
          peer: PeerInfo,
          fullServices: () => readonly string[],
          snapshot: typeof proxy = proxy,
        ) => {
          const work = noBillingWorkFor(model, peer, pendingExtensions, resumeCandidates, carriedTestsByKey)
          return classifyScheduledTarget(peer, work?.service, fullServices, targetPolicyFor(model, snapshot), work?.work)
        }
        if (selectedPeerId && !resumeOnly) {
          const advertisedModels = runModels.filter((model) => {
            const eligibility = classifyVerificationTargetServices(
              selectedPeers[0]!,
              verifierModelServices(config.verifier, model),
              targetPolicyFor(model),
            )
            return eligibility.eligible || eligibility.code !== 'model_not_advertised'
          })
          if (options.all || assignedModels) {
            runModels = advertisedModels
            if (runModels.length === 0) {
              throw new Error(`peer ${selectedPeerId} does not advertise any audited model`)
            }
          } else if (advertisedModels.length === 0) {
            throw new Error(`peer ${selectedPeerId} does not advertise model ${runModels[0]}`)
          }
        }
        if (enrollmentBudget !== null && resumeOnly) {
          throw new Error('an audit resume is pending; complete it before enrolling new probes')
        }
        responseAuthReader = await openResponseAuthReader({
          dataDir: globalOptions.dataDir,
          timeoutMs: config.verifier?.responseAuthWaitTimeoutMs,
        })
        spendReader = await openRequestSpendReader({ dataDir: globalOptions.dataDir })
        const startedAtMs = Date.now()
        const runId = canonicalHashBytes32({
          domain: 'antseed-verifier-epoch-run-v1',
          epoch,
          models: runModels.map((model) => model.toLowerCase()),
          confirmationOnly: [...confirmationOnly.keys()].map((model) => model.toLowerCase()),
          peerIds: selectedPeerId ? [selectedPeerId] : undefined,
          buyerProxy: proxy.baseUrl,
          startedAt: startedAtMs,
        })
        // The auditor's address for a test's draw, read once: when a test first asks for it, or below.
        let auditorOfRun: Promise<string> | null = null
        const auditorForTests = (): Promise<string> => (auditorOfRun ??= (async () => {
          try {
            return (await resolveAuditorAddress({ config: config.verifier, dataDir: globalOptions.dataDir, flag: options.auditor })).address
          } catch {
            // The draw keeps its pairs unforeseeable through the seed; the address only sets auditors apart.
            return ''
          }
        })())
        // Each test's work for the whole run, made once before any lane (`testsOfRun`): a key, limiters of its own.
        const screensOfModel = await testsOfRun({
          epoch,
          epochDir: epochDirectory(evidenceDir, epoch),
          // A resumed run keeps the seeds of the run it resumes, so a test it left unfinished is drawn as before.
          runId: requestedResumeManifest?.runId ?? runId,
          auditor: auditorForTests,
          ownLimiters: {
            reference: () => createReferenceRequestLimiter(config.verifier),
            seller: () => new ConcurrencyLimiter(config.verifier?.auditMaxConcurrentBatches ?? 24),
          },
          warn: (line) => console.warn(chalk.yellow(line)),
          labAccess: (lab) => labAccessFrom(config.verifier, lab),
        }, config.verifier)
        // The address is read in every run, also one in which no test asked for it.
        await auditorForTests()
        // Confirmations assigned to this auditor: which got a target (or are already answered by a
        // result this epoch), and why each of the seller's other peers did not.
        const auditedConfirmations = new Set<string>()
        const confirmationSkipReasons = new Map<string, string[]>()
        const planModel = (model: string, peers: readonly PeerInfo[], snapshot: typeof proxy = proxy) => {
          let doneCount = 0
          const skipped: ModelVerificationSkip[] = []
          const targets = peers.flatMap((peer) => {
            if (!auditsPeer(model, peer)) return []
            takeNextConfirmation(model, peer, peers, snapshot)
            const confirmationKey = confirmationFor(model, peer) ? confirmationPlanKey(model, String(peer.onChainAgentId)) : null
            const notAudited = (reason: string): void => {
              if (confirmationKey) confirmationSkipReasons.set(confirmationKey, [...confirmationSkipReasons.get(confirmationKey) ?? [], reason])
            }
            const resumeCandidate = materialFor(resumeCandidates, model, peer)
            // A close call waiting for its extra set is finished with it, unless this seller now has a report to confirm
            // and the close call's first check is older than that report allows: then it is audited fresh, so a flag
            // of it is not refused as stale at submit.
            const waitingExtension = pendingExtensions.get(pendingExtensionKey(model, peer.peerId))
            const live = confirmationKey ? confirmationFor(model, peer) : undefined
            // Fresh by the earliest request of every set the evidence will hold, the first and each extra set already
            // pooled, as submit reads it; a set with no time is not fresh.
            const pendingExtension = waitingExtension && usableExtensionFor(model, waitingExtension.result, live)
              ? waitingExtension
              : undefined
            const carriedTests = materialFor(carriedTestsByKey, model, peer)
            if (!confirmationKey && peer.onChainAgentId != null) {
              const judged = alreadyJudgedOnEveryContract(othersOpinions, peer.onChainAgentId, targetServicesFor(model, peer, resumeCandidate?.service), model)
              if (judged) {
                doneCount += 1
                judgedByOthers.set(model, (judgedByOthers.get(model) ?? 0) + 1)
                return []
              }
            }
            if (resumeOnly && !resumeCandidate && !pendingExtension) return []
            const recheckDueAt = confirmationRecheckDueAt(model, peer)
            if (recheckDueAt !== null && recheckDueAt > Date.now() / 1_000) {
              // A confirmation's held UNDETERMINED: audited again only once its spacing has passed.
              doneCount += 1
              notAudited(`its UNDETERMINED (attempt ${epochCellFor(model, peer)!.attempts} of ${CONFIRMATION_ATTEMPTS}) `
                + `is audited again from ${new Date(recheckDueAt * 1_000).toISOString()}`)
              return []
            }
            // A seller's one retry waits instead of failing again in the same outage, also
            // when it resumes automatically from this epoch's retry cell. Only --resume-run skips it.
            const retryDueAt = sellerRetryWaitUntil(epochCellFor(model, peer), Date.now() / 1_000, resumeOnly, testTiming)
            if (retryDueAt !== null) {
              doneCount += 1
              notAudited(`its failed audit is retried from ${new Date(retryDueAt * 1_000).toISOString()}`)
              return []
            }
            if (!pendingExtension && finished(model, peer)) {
              doneCount += 1
              if (confirmationKey) auditedConfirmations.add(confirmationKey)
              return []
            }
            let fullServices: string[] | undefined
            const servicesForTarget = () => (fullServices ??= targetServicesFor(model, peer, resumeCandidate?.service))
            // A close call's extra questions and a repair retaining a kept billing record send no billing probe, so
            // only the Chat offer they are asked on is held to the cap; when that exact service is no longer eligible
            // (even if another canonical alias is), the seller is planned for a full audit as any other.
            const eligibility = classifyRunTarget(model, peer, servicesForTarget, snapshot)
            if (eligibility.eligible) {
              if (confirmationKey) auditedConfirmations.add(confirmationKey)
              const resumable = resumeCandidate
                && resumeCandidate.service.toLowerCase() === eligibility.service.toLowerCase()
              const carried = pendingExtension
                && pendingExtension.result.service.toLowerCase() === eligibility.service.toLowerCase()
              return [{
                peer,
                service: eligibility.service,
                resumeCandidate: resumable ? resumeCandidate : undefined,
                pendingExtension: carried ? pendingExtension : undefined,
                carriedTests: carriedTests && carriedTests.service.toLowerCase() === eligibility.service.toLowerCase() ? carriedTests : undefined,
                // The auditor's last attempt at this seller: a FLIPS that cannot run is then no result, never a failure.
                lastAuditorAttempt: (epochCellFor(model, peer)?.auditorAttempts ?? 0) >= AUDITOR_FAILURE_ATTEMPTS - 1,
              }]
            }
            if (eligibility.code !== 'model_not_advertised') {
              const policySkip = eligibility.code !== 'missing_response_auth'
              const priceSkip = eligibility.code === 'price_above_reference'
              skipped.push({
                peerId: peer.peerId,
                displayName: peer.displayName ?? null,
                agentId: peer.onChainAgentId ? String(peer.onChainAgentId) : null,
                service: eligibility.service,
                status: 'SKIPPED',
                code: eligibility.code,
                reason: eligibility.reason,
                outcomeReason: {
                  code: eligibility.code,
                  summary: eligibility.reason,
                  retryable: false,
                  source: policySkip ? 'policy' : 'response_auth',
                  affectedBatchCount: 0,
                  totalBatchCount: 0,
                  nextAction: priceSkip
                    ? 'seller must price at or below the reference'
                    : policySkip ? 'adjust buyer routing policy' : 'inspect verifier evidence',
                },
                source: 'preflight',
                auditId: null,
                evidencePath: null,
                evidenceHash: null,
              })
            }
            notAudited(eligibility.code === 'model_not_advertised'
              ? `peer ${peer.peerId.slice(0, 12)}… no longer advertises ${servicesForTarget().join(' or ')}`
              : `peer ${peer.peerId.slice(0, 12)}… is skipped: ${eligibility.reason}`)
            return []
          })
          // A closed audit window audits nobody new (`auditsPeer`), so no seller is counted above: without a
          // confirmation to audit, the model is finished for the epoch, not a model nobody advertises.
          const windowClosed = auditWindows.get(model)?.state === 'closed'
          return { model, skipped, targets, doneCount, windowClosed, held: [] as HeldSeller[], own: [] as HeldSeller[] }
        }
        type PlannedModel = ReturnType<typeof planModel>
        // Takes the operator's own sellers out of a model's plan. A failed read fails the plan, like the DIFF hold's.
        const leaveOutOwnSellers = async (planned: PlannedModel): Promise<PlannedModel> => {
          const agentOf = (target: PlannedModel['targets'][number]) => (target.peer.onChainAgentId == null ? null : BigInt(target.peer.onChainAgentId))
          const agentIds = planned.targets.flatMap((target) => agentOf(target) ?? [])
          if (!ownSellersOf || agentIds.length === 0) return planned
          let ownIds: Set<bigint>
          try {
            ownIds = await ownSellersOf(agentIds)
          } catch (error) {
            throw new Error(
              `could not read whether ${planned.model}'s sellers are this auditor's own (${asError(error).message}), so they were not audited: `
              + 'the contract leaves out a result on an own seller. `verifier watch` tries again at its next tick.',
              { cause: error },
            )
          }
          const isOwn = (target: PlannedModel['targets'][number]) => { const agentId = agentOf(target); return agentId !== null && ownIds.has(agentId) }
          const own = planned.targets.filter(isOwn).map((target): HeldSeller => {
            const agentId = String(target.peer.onChainAgentId)
            const reason = 'the seller belongs to this auditor\'s own operator, and the contract leaves such a result out'
            const key = confirmationPlanKey(planned.model, agentId)
            if (auditedConfirmations.delete(key)) confirmationSkipReasons.set(key, [reason])
            return { peerId: target.peer.peerId, agentId, service: target.service, reason }
          })
          return { ...planned, targets: planned.targets.filter((target) => !isOwn(target)), own }
        }
        // Takes the sellers the DIFF hold covers out of a model's plan. A held confirmation stays waiting,
        // with the hold as its reason. A failed read fails the plan: auditing the seller could clear its DIFF.
        const applyDiffHolds = async (planned: PlannedModel): Promise<PlannedModel> => {
          if (!holds || planned.targets.length === 0) return planned
          let reasons: Array<string | null>
          try {
            reasons = await holds.reasonsFor(planned.targets.map((target) => ({
              agentId: target.peer.onChainAgentId == null ? null : BigInt(target.peer.onChainAgentId),
              serviceHash: serviceHash(target.service),
            })))
          } catch (error) {
            throw new Error(
              `could not read whether ${planned.model}'s sellers have a recent DIFF (${asError(error).message}), so they were not audited: `
              + 'an audit could clear a DIFF that must stand. `verifier watch` tries again at its next tick.',
              { cause: error },
            )
          }
          const targets: PlannedModel['targets'] = []
          const held: HeldSeller[] = []
          for (const [index, target] of planned.targets.entries()) {
            const reason = reasons[index]
            // A confirmation answers another auditor's repeat DIFF: it is audited, and `verifier submit`
            // sends its result only if it is a DIFF too (a SAME or UNDETERMINED would clear the stored DIFF).
            if (!reason || confirmationFor(planned.model, target.peer)) {
              targets.push(target)
              continue
            }
            held.push({ peerId: target.peer.peerId, agentId: String(target.peer.onChainAgentId), service: target.service, reason })
          }
          return { ...planned, targets, held }
        }
        const planAudits = async (model: string, peers: readonly PeerInfo[], snapshot: typeof proxy = proxy): Promise<PlannedModel> => (
          applyDiffHolds(await leaveOutOwnSellers(planModel(model, peers, snapshot)))
        )
        const plannedModels: PlannedModel[] = []
        let planError: unknown
        for (const model of runModels) {
          try {
            plannedModels.push(await planAudits(model, selectedPeers))
          } catch (error) {
            // Nothing of this model is audited now; the others are, and the next round or tick plans it again.
            const reason = asError(error).message
            console.warn(chalk.yellow(`FAILED ${model}: ${reason}`))
            recordEnrollmentFailure(model, error)
            planError ??= error
            for (const agentId of confirmations.get(model)?.keys() ?? []) auditedConfirmations.delete(confirmationPlanKey(model, agentId))
          }
        }
        if (plannedModels.length === 0 && planError !== undefined) throw planError
        for (const { model, held, own } of plannedModels) {
          for (const entry of own) {
            console.log(chalk.yellow(`${model}: agent ${entry.agentId} (${entry.service}, peer ${entry.peerId.slice(0, 12)}…) not audited: ${entry.reason}`))
          }
          for (const entry of held) {
            console.log(chalk.yellow(`${model}: agent ${entry.agentId} (${entry.service}, peer ${entry.peerId.slice(0, 12)}…) held: ${entry.reason}`))
          }
        }
        if (options.fresh) {
          // A closed window was submitted, and with it this epoch's questions for the model: auditing its
          // sellers again on them would test answers a seller can look up. It is audited next epoch.
          for (const entry of plannedModels) {
            if (entry.windowClosed && entry.targets.length === 0) {
              console.log(chalk.yellow(`${entry.model}: --fresh does not audit it again: its audit window closed earlier this epoch, so its questions may already be public. It is audited again next epoch.`))
            }
          }
        }
        // A confirmation that gets no audit stays waiting; say why instead of dropping it silently.
        if (!resumeOnly) {
          // A --peer run only answers for the selected seller's confirmations.
          const relevant = selectedPeerId
            ? new Map([...confirmations].map(([model, agents]) => [model, new Map([...agents].filter(([agentId]) => (
              selectedPeers.some((peer) => String(peer.onChainAgentId) === agentId)
            )))]))
            : confirmations
          const unaudited = unauditedConfirmations({
            confirmations: relevant,
            plannedModels: plannedModels.map(({ model }) => model),
            audited: auditedConfirmations,
            reasons: confirmationSkipReasons,
          })
          const total = [...relevant.values()].reduce((sum, agents) => sum + agents.size, 0)
          if (total > 0) {
            console.log(chalk.cyan(
              `Confirmations for this auditor: ${total - unaudited.length} audited now (or answered by an earlier result this epoch), `
              + `${unaudited.length} cannot be audited now`,
            ))
          }
          for (const entry of unaudited) {
            console.log(chalk.yellow(
              `  ${entry.model}: agent ${entry.agentId} (${entry.service}) stays waiting: ${entry.reason}`,
            ))
          }
        }
        // A model whose sellers are all finished this epoch, or whose audit window is closed, has nothing left to run.
        // Held and own sellers count as finished: a model that has no others builds no questions.
        const hasWorkLeft = (entry: { targets: unknown[]; skipped: unknown[]; doneCount: number; windowClosed: boolean; held: unknown[]; own: unknown[] }): boolean => (
          entry.targets.length + entry.skipped.length > 0 || (entry.doneCount + entry.held.length + entry.own.length === 0 && !entry.windowClosed)
        )
        const preparedModels = plannedModels
          .filter(hasWorkLeft)
          .map(({ model, skipped, targets }) => ({ model, skipped, targets }))
        runModels = preparedModels.map((entry) => entry.model)
        if (epochState) {
          printEpochPlan(epoch, epochState, plannedModels, resumeCandidates, (model, peer) => epochCellFor(model, peer as PeerInfo))
        }
        if (preparedModels.every((entry) => entry.targets.length === 0)) {
          if (epochState && epochState.manifests.length > 0) {
            if (enrollmentFailures.size === 0) await noteProgress(evidenceDir)
            printEpochTable(epoch, await loadEpochState(evidenceDir, epoch, testTiming), runModels.length > 0 ? runModels : models)
            console.log(enrollmentFailures.size > 0
              ? chalk.yellow(`Epoch ${epoch}: ${enrollmentFailures.size} model(s) were not audited; the others have nothing left to audit.`)
              : chalk.green(`Epoch ${epoch}: nothing left to audit (sellers still skipped are listed above).`))
            console.log(`Next: antseed verifier submit`)
            return {
              left: enrollmentFailures.size, secondsLeftInEpoch: epochWindow.endsAt - await clock(), enrollmentFailures,
              failureWaits: true, failed: skippedUnpriced, problems: auditProblems,
            }
          }
        }
        const leftOutCount = plannedModels.reduce((total, entry) => total + entry.held.length + entry.own.length, 0)
        if (selectedPeerId && enrollmentFailures.size === 0 && leftOutCount === 0 && preparedModels.every((entry) => entry.targets.length + entry.skipped.length === 0)) {
          throw new Error(`peer ${selectedPeerId} does not currently advertise any selected verifier model`)
        }
        // Problems on the auditor's side stop the run here, before any request is paid for.
        const preRun = await collectRunWideProblems({
          config,
          dataDir: globalOptions.dataDir,
          epochSource: epochWindow.source,
          reserveUsdc: proxy.settings?.maxReserveAmountUsdc ?? null,
          sellerPeerIds: preparedModels.flatMap(({ targets }) => targets.map((target) => target.peer.peerId)),
        })
        if (recordHealth && preRun.depositSufficient) await recordDepositSufficient(evidenceDir)
        if (preRun.problems.length > 0) {
          if (!options.ignorePreRunChecks) throw new PreRunError(preRun)
          console.log(chalk.yellow(`Ignoring ${preRun.problems.length} pre-run problem(s) (--ignore-pre-run-checks):`))
          for (const problem of preRun.problems) console.log(chalk.yellow(`  - ${problem}`))
        }
        status = {
          version: 1,
          kind: 'antseed-verifier-status',
          state: 'running',
          runId,
          epoch,
          startedAt: new Date(startedAtMs).toISOString(),
          completedAt: null,
          epochStartedAt: epochTimestamp(epochWindow.startedAt),
          epochEndsAt: epochTimestamp(epochWindow.endsAt),
          currentModel: null,
          currentPeerId: null,
          activeAudits: [],
          queuedAudits: preparedModels.reduce((total, model) => total + model.targets.length, 0),
          models: runModels,
          modelsCompleted: 0,
          modelsTotal: runModels.length,
          auditsCompleted: 0,
          skipped: preparedModels.reduce((total, model) => total + model.skipped.length, 0),
          failures: 0,
          cost: emptyAuditCostSummary(),
          reasonCounts: countOutcomeReasons([], [], preparedModels.flatMap((entry) => entry.skipped)),
          message: 'starting verifier run',
        }
        await writeVerifierStatus(evidenceDir, status)
        await appendVerifierEvent(evidenceDir, epoch, {
          type: 'run-started', runId, epoch, models: runModels,
          resumedFromRunId: resumeSourceRunId,
          at: status.startedAt,
        })

        console.log(chalk.dim(`Epoch: ${epoch} (${status.epochStartedAt} – ${status.epochEndsAt})`))
        console.log(chalk.dim(`Epoch source: ${epochWindow.source}`))
        console.log(chalk.dim(`Buyer proxy: ${proxy.baseUrl} (pid ${proxy.pid})`))
        if (selectedPeerId) console.log(chalk.dim(`Peer selector: ${selectedPeerId}`))
        console.log(chalk.dim('Evidence: verified ResponseAuth required for every successful batch'))
        console.log(chalk.dim(`Eligibility: reputation >= ${buyerLimits.minPeerReputation}; price at or below the reference:`))
        for (const model of runModels) console.log(chalk.dim(`  ${describeAuditPriceCap(priceCaps.caps.get(model)!)}`))
        if (resumeSourceRunId) {
          console.log(chalk.dim(`Resume source: ${resumeSourceRunId} (${resumeCandidates.size} unresolved audit(s))`))
        }
        const pendingExtensionCount = pendingExtensions.size
        if (pendingExtensionCount > 0) {
          console.log(chalk.cyan(
            `Close calls waiting for extra questions from earlier runs this epoch: ${pendingExtensionCount}; asking them now`,
          ))
        }

        const maxConcurrentModels = config.verifier?.auditMaxConcurrentModels ?? 6
        const maxConcurrentPeersPerModel = config.verifier?.auditMaxConcurrentPeersPerModel ?? 4
        const maxConcurrentBatches = config.verifier?.auditMaxConcurrentBatches ?? 24
        const maxConcurrentBatchesPerPeer = config.verifier?.auditMaxConcurrentBatchesPerPeer ?? 2
        const batchLimiter = new ConcurrencyLimiter(maxConcurrentBatches)
        // Each seller's thinking suppression, discovered once per run (see `ProxyVerificationContext.sellerThinking`).
        const sellerThinking: NonNullable<ProxyVerificationContext['sellerThinking']> = new Map()
        const sellerLimiter = new KeyedSerialLimiter()
        const reportWatchProgress = createWatchProgressReporter(evidenceDir)
        const depositGate = new DepositGate({
          reserveUsdc: channelReserve(config, proxy.settings?.maxReserveAmountUsdc ?? null),
          deposit: () => readBuyerDeposit(config, globalOptions.dataDir),
          openChannels: () => sellersWithChannel(globalOptions.dataDir),
          say: (line) => runProgress!.above(() => console.log(chalk.yellow(line))),
          onPause: async (missing) => {
            if (recordHealth) await (missing === null ? recordDepositSufficient(evidenceDir) : recordDepositPause(evidenceDir, missing))
          },
          // A pause can last for hours: the watch waits, it is not stuck.
          whilePaused: reportWatchProgress,
          isOver: async () => await stopIfAuditorRemoved() || responseAuthReader!.failed?.aborted === true || await clock() >= epochWindow.endsAt,
        })
        const statusQueue = new SerialOperationQueue()
        const eventQueue = new SerialOperationQueue()
        const updateStatus = async (mutate: (value: VerifierStatusV1) => void): Promise<void> => {
          await statusQueue.run(async () => {
            mutate(status!)
            const current = status!.activeAudits[0] ?? null
            status!.currentModel = current?.model ?? null
            status!.currentPeerId = current?.peerId ?? null
            status!.message = status!.activeAudits.length > 0
              ? `running ${status!.activeAudits.length} audit(s), ${status!.queuedAudits} queued`
              : `${status!.queuedAudits} audit(s) queued`
            await writeVerifierStatus(evidenceDir, status!)
          })
          reportWatchProgress()
        }
        const closeCallExtensions = config.verifier?.closeCallExtensions ?? 2
        const closeCallRule = closeCallRuleForExtensions(closeCallExtensions)
        const extensionTotals: ExtensionRoundStats = {
          extended: 0, same: 0, diff: 0, undetermined: 0, continued: 0, pending: 0, cost: emptyAuditCostSummary(),
        }
        const appendEvent = async (event: Record<string, unknown>): Promise<void> => {
          await eventQueue.run(async () => { await appendVerifierEvent(evidenceDir, epoch, event) })
        }

        console.log(chalk.dim(
          `Concurrency: ${maxConcurrentModels} models, ${maxConcurrentPeersPerModel} peers/model, `
          + `${maxConcurrentBatches} total batches, ${maxConcurrentBatchesPerPeer} batches/audit`,
        ))
        // One shared limiter caps the reference requests in flight across every model's build.
        const concurrencyWarning = enrollmentBudget === null ? null : referenceConcurrencyWarning(config.verifier)
        if (concurrencyWarning) console.warn(chalk.yellow(concurrencyWarning))
        const requestLimiter = enrollmentBudget === null ? null : createReferenceRequestLimiter(config.verifier)
        // The tests ask the reference in every run, also one that builds no question set: one
        // limiter for the run, so its models' reference asks share the configured cap.
        const testReferenceLimiter = requestLimiter ?? createReferenceRequestLimiter(config.verifier)
        runProgress = new VerifierRunProgress(preparedModels.map(({ model, targets, skipped }) => ({
          model,
          providerCount: targets.length + skipped.length,
          skippedCount: skipped.length,
        })))
        runProgress.start()

        type ModelLane = (typeof preparedModels)[number] & { proxy: typeof proxy }
        const auditModel = async (
          { model, skipped, targets, proxy: laneProxy }: ModelLane,
        ): Promise<EpochAuditSummaryV1['models'][number]> => {
          const modelStartedAt = new Date().toISOString()
          await appendEvent({
            type: 'model-started', runId, epoch, model, at: modelStartedAt,
          })
          for (const entry of skipped) {
            await appendEvent({
              type: 'audit-skipped', runId, epoch, model, peerId: entry.peerId,
              code: entry.code, reason: entry.reason, outcomeReason: entry.outcomeReason,
              source: entry.source, at: modelStartedAt,
            })
          }
          runProgress!.activate(model)
          if (!runProgress!.interactive) {
            console.log(chalk.dim(`${model}: ${targets.length} eligible target(s), ${skipped.length} skipped`))
            if (judgedByOthers.get(model)) {
              console.log(chalk.yellow(`${model}: ${judgedByOthers.get(model)} seller(s) already judged by another auditor this epoch; not audited again (one audit and one confirmation per seller, never a third opinion)`))
            }
          }

          // Every seller is asked this epoch's question set; a resumed audit may still use an older reference.
          const referenceSources = new Map<string, KbfReferenceV1>()
          // The side files the tests' screens write beside the model's audits this run, as written: a seller's audit
          // reads why a test kept no record from them (`RecordCheck.whyNoRecord`) before a write has reached the disk.
          const runFiles = new Map<string, unknown>()
          // The screens of this model's tests (`testsOfRun`), each built by its test from what the run hands it here.
          const screens = screensOfModel({
            model,
            // Every seller of the model the buyer would audit, not only the ones this run audits. Listed when a test
            // asks for it, as each test listed it for itself.
            get sellers() {
              return auditableSellers(laneProxy.peers, verifierModelServices(config.verifier, model), targetPolicyFor(model, laneProxy))
            },
            // Input-overhead witnesses: preserve all eligible Chat offers per peer until replay admission selects one.
            get inputOverheadSellers() {
              return auditableSellerOffers(laneProxy.peers, verifierModelServices(config.verifier, model), targetPolicyFor(model, laneProxy), 'chat')
            },
            // The billing check's crowd: preserve all eligible native offers per peer until replay admission selects one.
            get billingSellers() {
              return auditableSellerOffers(laneProxy.peers, verifierModelServices(config.verifier, model), targetPolicyFor(model, laneProxy), 'billing')
            },
            seller: {
              proxyBaseUrl: laneProxy.baseUrl,
              responseAuthReader: responseAuthReader!,
              limiter: batchLimiter,
              requestTimeoutMs: config.verifier?.probeRequestTimeoutMs ?? 120_000,
              spendReader,
            },
            reference: bankRouteOracle({
              model,
              config: config.verifier,
              catalog: () => loadConfiguredVerifierModelCatalog(config.verifier),
              buyerProxyPort: config.buyer.proxyPort,
            }),
            limiters: { reference: testReferenceLimiter },
            report: {
              reference: (check, record) => {
                runFiles.set(`${check}-reference.json`, testReferenceFile(model, check, record))
                void writeTestReference(modelAuditsDirectory(evidenceDir, epoch, model, runId), model, check, record)
              },
              file: (name, content) => {
                runFiles.set(name, content)
                return writeJsonAtomic(join(modelAuditsDirectory(evidenceDir, epoch, model, runId), name), content, true)
              },
              warn: (line) => runProgress!.above(() => console.warn(chalk.yellow(line))),
              note: (line) => runProgress!.above(() => console.log(chalk.yellow(line))),
            },
          })
          // First audits and extra sets share timeouts and concurrency; only where evidence goes differs.
          const verificationContext = (peer: PeerInfo, auditEvidenceDir: string): ProxyVerificationContext => ({
            proxy: laneProxy,
            priceCap: priceCaps.caps.get(model)!,
            evidenceDir: auditEvidenceDir,
            checkpointRootDir: modelAuditsDirectory(evidenceDir, epoch, model, runId),
            requestTimeoutMs: config.verifier?.probeRequestTimeoutMs ?? 120_000,
            auditTimeoutMs: config.verifier?.auditPeerTimeoutMs ?? 600_000,
            auditMaxTimeoutMs: config.verifier?.auditPeerMaxTimeoutMs ?? DEFAULT_AUDIT_MAX_TIMEOUT_MS,
            responseAuthReader: responseAuthReader!,
            batchConcurrency: Math.min(
              maxConcurrentBatchesPerPeer,
              peer.maxConcurrency && peer.maxConcurrency > 0 ? peer.maxConcurrency : maxConcurrentBatchesPerPeer,
            ),
            batchConcurrencyPromotionLatencyMs: config.verifier?.auditConcurrencyPromotionLatencyMs ?? 30_000,
            batchLimiter,
            sellerThinking,
            runFile: (name) => (runFiles.has(name) ? Promise.resolve(runFiles.get(name)) : readJsonIfExists<unknown>(join(modelAuditsDirectory(evidenceDir, epoch, model, runId), name)).catch(() => null)),
            ...screens,
          })
          const notStarted = async () => {
            await updateStatus((value) => { value.queuedAudits -= 1 })
            return { result: null, failure: null, skipped: null }
          }
          const outcomes = await mapConcurrently(targets, maxConcurrentPeersPerModel, async (target) => {
            // Sellers not started yet are left alone; the ones already being audited finish.
            if (await stopIfAuditorRemoved()) return notStarted()
            if (target.pendingExtension) {
              // The first check ran in an earlier run; only its extra questions are left.
              await updateStatus((value) => { value.queuedAudits -= 1 })
              runProgress!.recordVerdict(model, target.pendingExtension.result.status, target.pendingExtension.result.outcomeReason)
              if (!runProgress!.interactive) {
                console.log(chalk.dim(
                  `Close call ${target.peer.peerId.slice(0, 12)}… from run ${target.pendingExtension.runId.slice(0, 10)}: extra questions only`,
                ))
              }
              return { result: target.pendingExtension.result, failure: null, skipped: null }
            }
            return sellerLimiter.run(target.peer.peerId, async () => await depositGate.run(target.peer.peerId, async () => {
              // The wait for the seller's slot or for free deposit can outlast another model's whole audit of it: ask again.
              if (await stopIfAuditorRemoved()) return notStarted()
              const startedAt = new Date().toISOString()
              await updateStatus((value) => {
                value.queuedAudits -= 1
                value.activeAudits.push({ model, peerId: target.peer.peerId, startedAt })
              })
              if (!runProgress!.interactive) {
                console.log(chalk.dim(`Verifying ${model} on ${target.peer.peerId.slice(0, 12)}… (${target.service})`))
              }
              // A confirmation of a waiting DIFF runs the check that flagged it to its end.
              const confirming = confirmationFor(model, target.peer)
              const confirmingChecks = confirming?.firstChecks && normalized(confirming.service) === normalized(target.service)
                ? confirming.firstChecks
                : null
              // The report this audit confirms: the live one, or, where none waits for it now (--resume-run reads no
              // waiting reports), the one its earlier attempt confirmed, so its stage and its material stay that report's.
              const confirmingIdentity: ConfirmationIdentity | null = confirmingChecks
                ? { checks: confirmingChecks, ...(confirming?.firstReportedAt !== undefined ? { reportedAt: confirming.firstReportedAt } : {}) }
                : target.resumeCandidate?.confirming ?? null
              try {
                let reservationAuditId: string
                let reference
                let auditId: string
                let resume: ModelVerificationResumeInput | undefined
                // Seconds, as submit reads them; with no report time nothing is fresh.
                const freshForReport = (at: number | null): boolean => (
                  confirmingIdentity?.reportedAt !== undefined && isFreshConfirmation(at, confirmingIdentity.reportedAt, testTiming)
                )
                // Into a confirmation only material of an earlier confirmation of the same report and tests, fresh for
                // it: its test records and its question batches alike (`resumeMaterialFor`).
                const carriedFor = (records: StoredCheckRecords, source: ConfirmationIdentity | null | undefined): StoredCheckRecords => (
                  resumeMaterialFor({ exchanges: [], records, confirming: source ?? null }, confirmingIdentity, freshForReport).records
                )
                // A confirmation resumes an earlier attempt only when that attempt confirmed this same report. Otherwise
                // the earlier attempt (another report's, or a first look's) is closed: a new audit with a new reservation,
                // none of its answers reused. A reservation is an entry on the epoch's one shared set, so the seller is
                // asked the same questions again in full; a disjoint set would need newly calibrated questions.
                const resumable = target.resumeCandidate && (!confirmingIdentity
                  || (target.resumeCandidate.confirming !== undefined && sameConfirmation(target.resumeCandidate.confirming, confirmingIdentity)))
                  ? target.resumeCandidate
                  : undefined
                const closedAttempt = target.resumeCandidate && !resumable ? target.resumeCandidate : undefined
                const loaded = resumable ? await loadModelAuditReservation({
                  banksDir,
                  model,
                  sellerPeerId: target.peer.peerId,
                  auditId: resumable.reservationAuditId,
                  config: config.verifier,
                }) : null
                // A submit may have published its set since the plan: then a new audit on the current set,
                // without the answers already given, so no question of a public set is asked.
                if (resumable && loaded?.retired) await voidRetiredReservation(banksDir, resumable)
                if (resumable && target.resumeCandidate && loaded && !loaded.retired) {
                  validateResumeCandidate(target.resumeCandidate, loaded.reference, target.service, epoch)
                  reservationAuditId = target.resumeCandidate.reservationAuditId
                  reference = loaded.reference
                  auditId = canonicalHashBytes32({
                    domain: 'antseed-verifier-repair-audit-v1',
                    runId,
                    parentAuditId: target.resumeCandidate.auditId,
                    startedAt,
                  })
                  const material = resumeMaterialFor(target.resumeCandidate, confirmingIdentity, freshForReport)
                  resume = {
                    parentAuditId: target.resumeCandidate.auditId,
                    reservationAuditId: target.resumeCandidate.reservationAuditId,
                    parentEvidenceHash: target.resumeCandidate.evidenceHash,
                    exchanges: material.exchanges,
                    records: material.records,
                  }
                } else {
                  const reserved = await reserveModelAuditReference({
                    banksDir,
                    model,
                    sellerPeerId: target.peer.peerId,
                    service: target.service,
                    runId,
                    epoch,
                    config: config.verifier,
                  })
                  reservationAuditId = reserved.auditId
                  reference = reserved.reference
                  auditId = reserved.auditId
                  // The closed attempt's reservation is voided only once its replacement is reserved: a failed
                  // replacement leaves the earlier attempt usable.
                  if (closedAttempt) {
                    await voidModelAuditReference({
                      banksDir, model, sellerPeerId: target.peer.peerId, auditId: closedAttempt.reservationAuditId,
                      reason: OTHER_REPORT_VOID_REASON,
                    })
                  }
                }
                referenceSources.set(reference.referenceId, reference)
                const verified = await verifyModelTarget({
                  context: verificationContext(target.peer, modelAuditSellersDirectory(evidenceDir, epoch, model, runId)),
                  target: target.peer,
                  service: target.service,
                  reference,
                  auditId,
                  resume,
                  checkpointIdentity: { runId, epoch, model },
                  ...(confirmingIdentity ? { confirming: confirmingIdentity } : {}),
                  ...(target.lastAuditorAttempt ? { lastAuditorAttempt: true } : {}),
                  // A fresh audit (no resume) carries the settled tests of the attempt it retries.
                  ...(!resume && target.carriedTests
                    ? { carried: carriedFor(target.carriedTests.records, target.carriedTests.confirming) }
                    : !resume && target.resumeCandidate?.records
                      ? { carried: carriedFor(target.resumeCandidate.records, target.resumeCandidate.confirming) }
                      : {}),
                })
                // New first audits are decided by the close-call rule unless it is turned off; every audit asks its
                // questions, so the rule always applies. The audit's verdict is settled again with it: a close call
                // of a confirmation that repeats the questions waits for its extra set.
                const result = verified.status !== 'SKIPPED' && closeCallRule
                  ? settleAuditVerdict({ ...verified, decisionRule: closeCallRule.id })
                  : verified
                if (result.status === 'SKIPPED') {
                  await voidModelAuditReference({
                    banksDir,
                    model,
                    sellerPeerId: target.peer.peerId,
                    auditId: reservationAuditId,
                    reason: `${result.code}: ${result.reason}`,
                  })
                  await appendEvent({
                    type: 'audit-skipped', runId, epoch, model, peerId: result.peerId,
                    auditId: result.auditId, code: result.code, reason: result.reason,
                    outcomeReason: result.outcomeReason, source: result.source,
                    evidencePath: result.evidencePath, at: new Date().toISOString(),
                    ...(result.cost ? { cost: result.cost } : {}),
                  })
                  // A pre-check that ran before the seller was skipped was paid for.
                  if (result.cost) await updateStatus((value) => { value.cost = addAuditCostSummaries(value.cost, result.cost!) })
                  await updateStatus((value) => { value.skipped += 1 })
                  await updateStatus((value) => incrementReasonCount(value.reasonCounts, result.outcomeReason))
                  runProgress!.recordSkip(model, result.outcomeReason)
                  if (!runProgress!.interactive) {
                    console.log(chalk.yellow(`SKIPPED ${target.peer.peerId.slice(0, 12)}…: ${result.reason}`))
                  }
                  return { result: null, failure: null, skipped: result }
                }
                // The one shared decision, never the stored status: a close call waiting for its extra set is PENDING.
                const decision = auditDecision(result)
                const shownVerdict = decision.pending ? 'PENDING' : decision.audit.verdict
                await appendEvent({
                  type: 'audit-completed', runId, epoch, model, peerId: result.peerId,
                  auditId: result.auditId, verdict: shownVerdict, cost: result.cost,
                  outcomeReason: result.outcomeReason,
                  // Every test that flagged, and the questions' own verdict and reason, apart from the audit's.
                  flaggedBy: shownVerdict === 'DIFF' ? flaggedSummaryChecks(result) : [],
                  questionsVerdict: decision.questionsStatus,
                  questionsOutcomeReason: result.questionsOutcomeReason ?? null,
                  at: new Date().toISOString(),
                })
                await updateStatus((value) => {
                  value.auditsCompleted += 1
                  value.cost = addAuditCostSummaries(value.cost, result.cost)
                  incrementReasonCount(value.reasonCounts, result.outcomeReason)
                })
                runProgress!.recordVerdict(model, decision.audit.verdict, result.outcomeReason)
                if (!runProgress!.interactive) {
                  // Every test that flagged, each with what it saw, then the questions' own verdict and reason, in one bracket.
                  const flagged = shownVerdict === 'DIFF' ? flaggedSummaryChecks(result) : []
                  const questionsReason = result.questionsOutcomeReason?.code
                  const parts = [
                    ...(flagged.length > 0 ? [`flagged by ${flagged.map(describeAuditCheck).join(', ')}`] : []),
                    ...testsInRunLine(result),
                    `questions ${decision.questionsStatus}${questionsReason ? ` (${questionsReason})` : ''}, ${result.parsedProbeCount}/${result.probeCount} scoreable`,
                    `$${result.cost.estimatedCostUsd.toFixed(6)}`,
                  ]
                  console.log(chalk.green(`${shownVerdict} ${target.peer.peerId.slice(0, 12)}… (${parts.join('; ')})`))
                }
                return { result, failure: null, skipped: null }
              } catch (error) {
                const reason = asError(error).message
                const outcomeReason = failureOutcomeReason(reason)
                const failure: ModelVerificationFailure = {
                  peerId: target.peer.peerId,
                  agentId: target.peer.onChainAgentId ? String(target.peer.onChainAgentId) : null,
                  service: target.service,
                  status: 'FAILED',
                  reason,
                  outcomeReason,
                  // A test did not start the audit: the mark the planner reads beside the text.
                  ...(error instanceof AuditNotStarted ? { notStartedBy: error.by } : {}),
                  // A failed confirmation is an attempt on the report it was for.
                  ...(confirmingIdentity ? { confirming: [...confirmingIdentity.checks], ...(confirmingIdentity.reportedAt !== undefined ? { confirmingReportedAt: confirmingIdentity.reportedAt } : {}) } : {}),
                }
                runProgress!.recordFailure(model, outcomeReason)
                if (!runProgress!.interactive) {
                  console.warn(chalk.yellow(`FAILED ${target.peer.peerId.slice(0, 12)}…: ${reason}`))
                }
                await appendEvent({
                  type: 'audit-failed', runId, epoch, model, peerId: target.peer.peerId,
                  reason, outcomeReason, at: new Date().toISOString(),
                })
                await updateStatus((value) => {
                  value.failures += 1
                  incrementReasonCount(value.reasonCounts, outcomeReason)
                })
                return { result: null, failure, skipped: null }
              } finally {
                await updateStatus((value) => {
                  value.activeAudits = value.activeAudits.filter((audit) => !(
                    audit.model === model && audit.peerId === target.peer.peerId
                  ))
                })
              }
            }) ?? await notStarted())
          })
          const firstResults = outcomes.flatMap((outcome) => outcome.result ? [outcome.result] : [])
          const failures = outcomes.flatMap((outcome) => outcome.failure ? [outcome.failure] : [])
          let results = firstResults
          const targetByPeer = new Map(targets.map((target) => [target.peer.peerId.toLowerCase(), target]))
          // Extra questions for a close call on the same seller and service as its first check, with
          // their own evidence directory and audit ID.
          const verifyFollowUp = async (input: {
            first: ModelVerificationTargetResult
            reference: KbfReferenceV1
            reservationAuditId: string
          }): Promise<ModelVerificationTargetResult | ModelVerificationSkip> => {
            // Extra questions pay the seller like a first audit. A removed auditor asks none, and the
            // close call stays pending with its reservation, as after an interrupted extension.
            if (await stopIfAuditorRemoved()) throw new Error('this auditor was removed as an approved auditor')
            const target = targetByPeer.get(input.first.peerId.toLowerCase())
            if (!target) throw new Error(`seller ${input.first.peerId} is no longer a target`)
            referenceSources.set(input.reference.referenceId, input.reference)
            const followUp = await verifyModelTarget({
              context: verificationContext(
                target.peer,
                modelAuditExtensionsDirectory(evidenceDir, epoch, model, runId, extensionSets(input.first).length + 1),
              ),
              target: target.peer,
              service: target.service,
              reference: input.reference,
              auditId: canonicalHashBytes32({
                domain: 'antseed-verifier-extension-audit-v1',
                runId,
                firstAuditId: input.first.auditId,
                reservationAuditId: input.reservationAuditId,
              }),
              checkpointIdentity: { runId, epoch, model },
              extension: true,
            })
            if (followUp.status === 'SKIPPED') {
              await voidModelAuditReference({
                banksDir, model, sellerPeerId: input.first.peerId, auditId: input.reservationAuditId,
                reason: `${followUp.code}: ${followUp.reason}`,
              })
            } else {
              await updateStatus((value) => { value.cost = addAuditCostSummaries(value.cost, followUp.cost) })
            }
            return followUp
          }
          if (closeCallExtensions > 0) {
            const extended = await runExtensionRounds({
              results,
              reserve: async (first) => {
                // A removed auditor reserves no extra set either; the close call stays pending.
                if (await stopIfAuditorRemoved()) throw new Error('this auditor was removed as an approved auditor')
                // Only extra sets of the set its first audit was asked pool with it.
                const firstEvidence = await verifyProxyAuditEvidenceFile(first.evidencePath, first.evidenceHash)
                return reserveExtensionReference({
                  banksDir, model, sellerPeerId: first.peerId, service: first.service,
                  runId, epoch, firstReferenceId: firstEvidence.reference.referenceId, probeCount: first.probeCount,
                  extensionIndex: extensionSets(first).length + 1,
                  config: config.verifier,
                })
              },
              verify: (first, reference, reservationAuditId) => verifyFollowUp({ first, reference, reservationAuditId }),
              concurrency: async (tasks) => {
                await mapConcurrently(tasks, maxConcurrentPeersPerModel, (task) => task())
              },
              log: (message) => console.log(chalk.cyan(`[close-call:${model}] ${message}`)),
            })
            results = extended.results
            extensionTotals.extended += extended.stats.extended
            extensionTotals.same += extended.stats.same
            extensionTotals.diff += extended.stats.diff
            extensionTotals.undetermined += extended.stats.undetermined
            extensionTotals.continued += extended.stats.continued
            extensionTotals.pending += extended.stats.pending
            extensionTotals.cost = addAuditCostSummaries(extensionTotals.cost, extended.stats.cost)
            for (const result of results) {
              const before = firstResults.find((first) => first.auditId === result.auditId)
              const latest = latestExtension(result)
              if (!latest || extensionSets(result).length === (before ? extensionSets(before).length : 0)) continue
              await appendEvent({
                type: 'audit-extended', runId, epoch, model, peerId: result.peerId,
                firstAuditId: result.auditId, extensionAuditId: latest.auditId,
                extensionAuditIds: extensionSets(result).map((set) => set.auditId),
                firstPValue: latest.firstLook.pValue, pooledPValue: latest.pooled.pValueBinomial,
                verdict: auditDecision(result).pending ? 'PENDING' : auditDecision(result).audit.verdict, at: new Date().toISOString(),
              })
            }
          }
          const allSkipped = [
            ...skipped,
            ...outcomes.flatMap((outcome) => outcome.skipped ? [outcome.skipped] : []),
          ].sort((left, right) => left.peerId.localeCompare(right.peerId))

          const noAuditableProviders = targets.length === 0 && allSkipped.length === 0
          if (noAuditableProviders) {
            const reason = resumeOnly
              ? `no currently eligible advertised provider matched the unresolved ${model} audit(s) from run ${resumeSourceRunId}`
              : `no peers advertise ${model} with ResponseAuth support`
            const outcomeReason = failureOutcomeReason(reason)
            failures.push({
              peerId: `model:${model}`,
              displayName: `${model} audit`,
              agentId: null,
              service: model,
              status: 'FAILED',
              reason,
              outcomeReason,
            })
            console.warn(chalk.yellow(`${model}: ${reason}`))
            await updateStatus((value) => { value.failures += 1 })
            await updateStatus((value) => incrementReasonCount(value.reasonCounts, outcomeReason))
            await appendEvent({
              type: 'audit-failed', runId, epoch, model, peerId: null,
              reason, outcomeReason, at: new Date().toISOString(),
            })
            runProgress!.recordFailure(model, outcomeReason)
          }
          // Results answering a DIFF that waits for this auditor's confirmation: an UNDETERMINED among
          // them is held and audited again before it is submitted (see `CONFIRMATION_ATTEMPTS`).
          results = results.map((result) => {
            const target = targetByPeer.get(result.peerId.toLowerCase())
            const confirmation = target ? confirmationFor(model, target.peer) : undefined
            return confirmation && confirmation.waiting.some((tally) => tally.verdict === 'DIFF')
              && normalized(confirmation.service) === normalized(result.service)
              ? { ...result, confirmsDiff: true }
              : result
          })
          const modelCompletedAt = new Date().toISOString()
          // A seller skipped after a paid check (a pre-check before a runtime skip) cost what that check cost.
          const modelCost = addAuditCostSummaries(
            ...results.map((result) => result.cost),
            ...allSkipped.flatMap((skip) => (skip.cost ? [skip.cost] : [])),
          )
          const reasonCounts = countOutcomeReasons(results, failures, allSkipped)
          const consensusEvidence = await writeModelProbeConsensusEvidence({
            directory: modelAuditsDirectory(evidenceDir, epoch, model, runId),
            referencesDirectory: modelReferencesDirectory(evidenceDir, epoch, model),
            runId,
            epoch,
            model,
            createdAt: modelCompletedAt,
            results,
            referenceSources: [...referenceSources.values()],
          })
          addModelAuditProblems(auditProblems, { model, results, failures })
          if (results.some(isSubmittableResult)) {
            submittableModels.add(model)
          }
          const summaryPath = await writeModelAuditSummary(evidenceDir, epoch, model, {
            version: 1,
            kind: 'antseed-verifier-model-summary',
            runId,
            epoch,
            model,
            startedAt: modelStartedAt,
            completedAt: modelCompletedAt,
            results,
            failures,
            skipped: allSkipped,
            cost: modelCost,
            reasonCounts,
            consensusEvidencePath: consensusEvidence.consensusPath,
            referenceIntegrityPaths: consensusEvidence.referenceIntegrityPaths,
          })
          await writeModelAuditManifest({
            directory: modelAuditsDirectory(evidenceDir, epoch, model, runId),
            runId,
            epoch,
            model,
            summaryPath,
            consensusPath: consensusEvidence.consensusPath,
            referenceIntegrityPaths: consensusEvidence.referenceIntegrityPaths,
            results,
          })
          const modelSummary = {
            model,
            summaryPath,
            reportPath: modelAuditReportPath(evidenceDir, epoch, model),
            resultCount: results.length,
            failureCount: failures.length,
            skippedCount: allSkipped.length,
            cost: modelCost,
            reasonCounts,
          }
          await updateStatus((value) => { value.modelsCompleted += 1 })
          await appendEvent({
            type: 'model-completed', runId, epoch, model, summaryPath,
            resultCount: results.length, failureCount: failures.length,
            skippedCount: allSkipped.length, cost: modelCost,
            at: modelCompletedAt,
          })
          runProgress!.complete(model)
          return modelSummary
        }

        const buildQuestionSet = async (model: string): Promise<boolean> => {
          const log = (message: string) => {
            reportWatchProgress()
            runProgress!.above(() => console.log(chalk.dim(`[enrollment:${model}] ${message}`)))
          }
          const sellersToAudit = selectedPeers.filter((peer) => {
            if (!auditsPeer(model, peer) || finished(model, peer)) return false
            return classifyRunTarget(
              model,
              peer,
              () => targetServicesFor(model, peer, materialFor(resumeCandidates, model, peer)?.service),
            ).eligible
          })
          if (sellersToAudit.length === 0) {
            log('no eligible seller left to audit; no enrollment calls needed')
            return true
          }
          try {
            const referencesDir = config.verifier?.referencesDir ?? join(globalOptions.dataDir, 'verifier', 'references')
            // Every seller of the model is asked this epoch's question set, built now when there is none.
            await ensureEpochQuestionSet({
              model, banksDir, referencesDir,
              config: config.verifier,
              maxRequests: enrollmentBudget!,
              epoch,
              runId: canonicalHashBytes32({ domain: 'antseed-verifier-question-set-build-v1', epoch, model, at: Date.now() }),
              extensionCount: closeCallRuleForExtensions(config.verifier?.closeCallExtensions ?? 2)?.maxExtensions ?? 0,
              buyerProxyPort: config.buyer.proxyPort,
              requestLimiter: requestLimiter!,
              log,
            })
            return true
          } catch (error) {
            const reason = asError(error).message
            runProgress!.above(() => console.warn(chalk.yellow(`SKIPPED ${model}: enrollment failed: ${reason}`)))
            recordEnrollmentFailure(model, error)
            return false
          }
        }

        // What a model's plan adds to the status totals. Lanes change it as they plan again or stop.
        const replaceStatusPlan = (before: StatusPlan, after: StatusPlan): Promise<void> => updateStatus((value) => {
          value.queuedAudits += after.targets.length - before.targets.length
          value.skipped += after.skipped.length - before.skipped.length
          for (const entry of before.skipped) decrementReasonCount(value.reasonCounts, entry.outcomeReason)
          for (const entry of after.skipped) incrementReasonCount(value.reasonCounts, entry.outcomeReason)
        })

        // A model that leaves the run before its audits start gives back what its plan added.
        const leaveRun = async (model: string, plan: StatusPlan, phase: string, failure?: unknown): Promise<null> => {
          if (failure !== undefined) recordEnrollmentFailure(model, failure)
          await replaceStatusPlan(plan, { targets: [], skipped: [] })
          await updateStatus((value) => { value.modelsTotal -= 1 })
          runProgress!.setPhase(model, phase)
          return null
        }
        const planLane = async (model: string, before: StatusPlan, laneProxy: typeof proxy) => {
          const peers = selectedPeerId ? [selectVerifierPeer(laneProxy.peers, selectedPeerId)] : laneProxy.peers
          const planned = await planAudits(model, peers, laneProxy)
          await replaceStatusPlan(before, planned)
          runProgress!.updatePlan(model, planned.targets.length + planned.skipped.length, planned.skipped.length)
          return planned
        }
        // Models the epoch's cutoff stopped. That isn't a failure or work left: they wait for the next epoch.
        const modelsPastCutoff = new Set<string>()
        // The start of the round's rule, applied to a lane now. Past the cutoff a model without a window
        // gets none: its confirmations are still audited, and with none it stops here.
        const applyEpochCutoff = async (lane: ModelLane): Promise<ModelLane | null> => {
          const { model } = lane
          if (auditWindows.get(model) !== null || !(await readLateInEpoch())) return lane
          const planned = await planLane(model, lane, lane.proxy)
          if (planned.targets.length > 0) return { ...lane, targets: planned.targets, skipped: planned.skipped }
          modelsPastCutoff.add(model)
          runProgress!.above(() => console.log(chalk.yellow(
            `Less than ${MIN_SECONDS_FOR_ANOTHER_ROUND / 60} minutes left in the epoch: ${model}, not audited yet this epoch, waits for the next one.`,
          )))
          return await leaveRun(model, planned, 'waits for the next epoch')
        }

        /** Right before the model's window opens: with the sellers the buyer knows now, or not yet (`auditWindowWait`). */
        const awaitSellers = async (lane: ModelLane): Promise<ModelLane | null> => {
          const { model } = lane
          const laneProxy = await loadBuyerProxySnapshot(globalOptions.dataDir)
          const services = verifierModelServices(config.verifier, model)
          const wait = await auditWindowWait({
            evidenceDir, epoch, model, epochEndsAt: epochWindow.endsAt, now: await clock(), buyer: laneProxy,
            offersModel: (peer) => services.some((service) => findAdvertisedService(peer, service) !== null),
            knownSellers: () => sellersAuditedSinceLastEpoch(config, epochWindow, model, globalOptions.dataDir),
          })
          if (wait) {
            const until = new Date(wait.until * 1_000).toISOString().slice(0, 16).replace('T', ' ')
            runProgress!.above(() => console.log(chalk.yellow(wait.expired
              ? `${model}: ${wait.reason}; its audit window opens with the sellers there are`
              : `${model}: its audit window does not open yet: ${wait.reason}. A later run opens it, from ${until} UTC on in any case.`)))
            if (!wait.expired) modelsAwaitingSellers.add(model)
          }
          const planned = await planLane(model, lane, laneProxy)
          if (planned.targets.length > 0) return { ...lane, targets: planned.targets, skipped: planned.skipped, proxy: laneProxy }
          return await leaveRun(model, planned, wait && !wait.expired ? 'waits for its sellers' : 'nothing left')
        }

        // Each model runs in its own lane: its build, then its audits as soon as the build is done.
        let epochChangedTo: string | undefined
        const prepareLane = async (prepared: (typeof preparedModels)[number]): Promise<ModelLane | null> => {
          const { model } = prepared
          let statusPlan: StatusPlan = prepared
          try {
            responseAuthReader!.failed?.throwIfAborted()
            let lane: ModelLane = { ...prepared, proxy }
            if (enrollmentBudget !== null) {
              if (await stopIfAuditorRemoved()) return await leaveRun(model, statusPlan, 'auditor removed')
              runProgress!.setPhase(model, 'building questions')
              const built = await buildQuestionSet(model)
              const now = await resolveEpoch()
              if (now.epoch !== epoch) {
                // This model's plan belongs to the previous epoch; the caller plans it again for the new one.
                epochChangedTo = now.epoch
                return await leaveRun(model, statusPlan, 'epoch changed')
              }
              if (!built) return await leaveRun(model, statusPlan, 'no question set')
              // A build can take hours, and sellers or the buyer process itself can change in the meantime.
              const laneProxy = await loadBuyerProxySnapshot(globalOptions.dataDir)
              const planned = await planLane(model, statusPlan, laneProxy)
              statusPlan = planned
              if (!hasWorkLeft(planned)) return await leaveRun(model, statusPlan, 'nothing left')
              lane = { model, skipped: planned.skipped, targets: planned.targets, proxy: laneProxy }
              runProgress!.setPhase(model, 'waiting')
            }
            const beforeChecks = await applyEpochCutoff(lane)
            if (!beforeChecks) return null
            lane = beforeChecks
            statusPlan = lane
            const problems = lane.targets.length === 0 ? [] : await collectQuestionSetProblems({
              config, banksDir, epoch, model,
            })
            if (problems.length > 0) {
              const ignored = options.ignorePreRunChecks === true
              runProgress!.above(() => {
                for (const problem of problems) {
                  console.warn(chalk.yellow(ignored ? `Ignoring (--ignore-pre-run-checks): ${problem}` : `SKIPPED ${problem}`))
                }
              })
              if (!ignored) return await leaveRun(model, statusPlan, 'no usable question set', problems.join('; '))
            }
            return lane
          } catch (error) {
            // For example the buyer stopped, or a --peer seller left, during this model's build.
            const reason = asError(error).message
            runProgress!.above(() => console.warn(chalk.yellow(`SKIPPED ${model}: ${reason}`)))
            return await leaveRun(model, statusPlan, 'failed', error)
          }
        }
        // With an audit slot taken, right before the audits: a lane can wait for its slot past the cutoff.
        const startLane = async (prepared: ModelLane): Promise<ModelLane | null> => {
          const { model } = prepared
          let lane = prepared
          try {
            responseAuthReader!.failed?.throwIfAborted()
            if (await stopIfAuditorRemoved()) return await leaveRun(model, lane, 'auditor removed')
            // A lane can wait for its slot into the next epoch: its questions and plan belong to this one,
            // and submit refuses its results. The caller plans it again for the new epoch.
            const now = await resolveEpoch()
            if (now.epoch !== epoch) {
              epochChangedTo = now.epoch
              return await leaveRun(model, lane, 'epoch changed')
            }
            const ready = await applyEpochCutoff(lane)
            if (!ready) return null
            lane = ready
            // The first run of a model this epoch opens its window with the sellers it audits now.
            const opensWindow = () => windowsOpenable && !lateInEpoch && !modelsAwaitingSellers.has(model)
              && auditWindows.get(model) === null && lane.targets.length > 0
            if (opensWindow()) {
              const found = await awaitSellers(lane)
              if (!found) return null
              lane = found
            }
            if (opensWindow()) {
              const opened = await openAuditWindow({
                evidenceDir, epoch, model, runId, sellers: lane.targets.map((target) => target.peer.peerId),
              })
              auditWindows.set(model, opened)
              runProgress!.above(() => console.log(chalk.cyan(`${model}: audit window opened with ${opened.sellers.length} seller(s); results are submitted together once every seller of it is finished`)))
            }
            return lane
          } catch (error) {
            const reason = asError(error).message
            runProgress!.above(() => console.warn(chalk.yellow(`SKIPPED ${model}: ${reason}`)))
            return await leaveRun(model, lane, 'failed', error)
          }
        }
        // The run's summary and manifest, written again each time a model finishes (`state: 'running'`), so
        // a model's paid audits are on record for `verifier submit` at once: a run that is stopped, dies or
        // is still waiting for a slow build no longer holds back the models it has finished. Writes go one
        // at a time, in the order of the models' lanes.
        const finishedModels: Array<EpochAuditSummaryV1['models'][number] | undefined> = []
        let recording: Promise<unknown> = Promise.resolve()
        // Models listed as unsubmitted for this run already: listing one again would undo a submit that sent it meanwhile.
        const listedUnsubmitted = new Set<string>()
        const writeRunRecord = async (final: boolean) => {
          const models = finishedModels.flatMap((entry) => entry ? [entry] : [])
          const completedAt = new Date().toISOString()
          const epochSummary = {
            version: 1,
            kind: 'antseed-verifier-epoch-summary',
            runId,
            epoch,
            epochStartedAt: status!.epochStartedAt,
            epochEndsAt: status!.epochEndsAt,
            startedAt: status!.startedAt,
            completedAt,
            reportPaths: models.map((model) => ({
              model: model.model,
              path: modelAuditReportPath(evidenceDir, epoch, model.model),
            })),
            models,
            failureCount: status!.failures,
            cost: status!.cost,
            reasonCounts: status!.reasonCounts ?? {},
          } satisfies EpochAuditSummaryV1
          const epochSummaryPath = await writeEpochAuditSummary(evidenceDir, epoch, epochSummary)
          const manifestPath = await writeVerifierRunManifest(evidenceDir, {
            version: 1,
            kind: 'antseed-verifier-run-manifest',
            runId,
            state: !final ? 'running' : status!.failures > 0 ? 'completed-with-failures' : 'completed',
            epoch,
            epochSource: epochWindow.source,
            epochStartedAt: status!.epochStartedAt,
            epochEndsAt: status!.epochEndsAt,
            startedAt: status!.startedAt,
            completedAt,
            summaryPath: epochSummaryPath,
            selection: selectedPeerId ? { peerIds: [selectedPeerId] } : undefined,
            ...(resumeSourceRunId !== null ? { repairOf: resumeSourceRunId } : {}),
            ...(confirmationOnly.size > 0 ? { confirmationOnly: [...confirmationOnly.keys()] } : {}),
            modelOrder: models.map((entry) => entry.model),
            models,
            failureCount: status!.failures,
            // A dry run's shortened waits, so its manifest and its published evidence tell its timing from the rules'.
            ...(testTiming ? { testTiming } : {}),
          })
          const pendingSubmitModels = models.map((entry) => entry.model).filter((model) => submittableModels.has(model) && !listedUnsubmitted.has(model))
          if (recordHealth && epochWindow.source === 'onchain' && pendingSubmitModels.length > 0) {
            const listed = await updateVerifierHealth(evidenceDir, (current) => ({
              epoch: epochHealth(current.epoch, {
                epoch: epochWindow.epoch,
                endsAt: epochWindow.endsAt,
                addUnsubmittedModels: pendingSubmitModels,
              }),
            }))
            if (listed) for (const model of pendingSubmitModels) listedUnsubmitted.add(model)
          }
          return { completedAt, epochSummary, epochSummaryPath, manifestPath }
        }
        const recordRun = (final: boolean): Promise<Awaited<ReturnType<typeof writeRunRecord>>> => {
          const written = recording.then(() => writeRunRecord(final))
          recording = written.catch(() => undefined)
          return written
        }
        // A model that fails here has no summary, so it stays out of the manifest and its window stays
        // open for the next round. The other models' finished audits are still recorded.
        const runLane = async (prepared: ModelLane, index: number): Promise<EpochAuditSummaryV1['models'][number] | null> => {
          const lane = await startLane(prepared)
          if (!lane) return null
          try {
            const summary = await auditModel(lane)
            finishedModels[index] = summary
            try {
              await recordRun(false)
            } catch (error) {
              // The final record is written again at the end of the run.
              runProgress!.above(() => console.warn(chalk.yellow(`${lane.model}: could not record its finished audits yet: ${asError(error).message}`)))
            }
            return summary
          } catch (error) {
            const reason = asError(error).message
            runProgress!.above(() => console.warn(chalk.yellow(`FAILED ${lane.model}: ${reason}`)))
            recordEnrollmentFailure(lane.model, error)
            await updateStatus((value) => { value.modelsTotal -= 1 })
            runProgress!.setPhase(lane.model, 'failed')
            return null
          }
        }
        const laneSummaries = await mapInLanes(preparedModels, maxConcurrentModels, prepareLane, runLane)
        const epochModels = laneSummaries.flatMap((entry) => entry ? [entry] : [])
        runProgress.finish()
        if (epochModels.length === 0) {
          responseAuthReader.failed?.throwIfAborted()
          // Nothing was audited, so there is no run to record. The next round builds the models again.
          const stopped = epochChangedTo !== undefined
            ? 'the epoch changed'
            : enrollmentFailures.size > 0 ? 'no model could be audited' : null
          if (epochChangedTo === undefined && enrollmentFailures.size > 0) {
            console.warn(chalk.yellow(`No model could be audited (${enrollmentFailures.size} failed).`))
          }
          status.state = stopped ? 'failed' : 'completed'
          status.completedAt = new Date().toISOString()
          status.currentModel = null
          status.currentPeerId = null
          status.message = stopped ?? (modelsPastCutoff.size > 0 ? 'too late in the epoch to open an audit window'
            : modelsAwaitingSellers.size > 0 ? 'waiting for the buyer to find the sellers' : 'nothing left to audit')
          await writeVerifierStatus(evidenceDir, status)
          await appendVerifierEvent(evidenceDir, epoch, {
            type: 'run-stopped', runId, epoch, reason: status.message, at: status.completedAt,
          })
          return {
            left: epochChangedTo === undefined ? enrollmentFailures.size : 0,
            secondsLeftInEpoch: epochWindow.endsAt - await clock(),
            enrollmentFailures,
            failureWaits: true,
            failed: skippedUnpriced,
            problems: auditProblems,
            ...(epochChangedTo === undefined ? {} : { epochChanged: epochChangedTo }),
          }
        }

        const { completedAt, epochSummary, epochSummaryPath, manifestPath } = await recordRun(true)
        const reportPaths = await writeModelAuditReports(evidenceDir, epoch, epochSummary)
        const overviewPath = await writeEpochOverview(
          evidenceDir, epoch, undefined,
          kbfModuleAttached ? await epochDisputes(config, epochWindow, globalOptions.dataDir) : new Set(),
        )
        status.state = status.failures > 0 ? 'failed' : 'completed'
        status.completedAt = completedAt
        status.currentModel = null
        status.currentPeerId = null
        status.message = status.failures > 0
          ? `completed with ${status.failures} failure(s)`
          : 'completed successfully'
        await writeVerifierStatus(evidenceDir, status)
        await appendVerifierEvent(evidenceDir, epoch, {
          type: 'run-completed', runId, epoch, summaryPath: epochSummaryPath,
          failures: status.failures, cost: status.cost, at: completedAt,
        })
        console.log(chalk.dim(`Summary: ${epochSummaryPath}`))
        console.log(chalk.dim(`Run manifest: ${manifestPath}`))
        for (const report of reportPaths) console.log(chalk.dim(`Report (${report.model}): ${report.path}`))
        if (overviewPath) console.log(chalk.cyan(`Epoch overview (all runs this epoch): ${overviewPath}`))
        const closeCallCount = extensionTotals.same + extensionTotals.diff + extensionTotals.undetermined + extensionTotals.pending
        if (closeCallExtensions > 0 && closeCallCount > 0) {
          console.log(chalk.cyan(
            `Close calls: ${closeCallCount}, ${extensionTotals.extended} extra set(s) asked `
            + `(${extensionTotals.same} SAME, ${extensionTotals.diff} DIFF, `
            + `${extensionTotals.undetermined} UNDETERMINED, ${extensionTotals.pending} waiting for extra questions), `
            + `$${extensionTotals.cost.estimatedCostUsd.toFixed(6)}`,
          ))
          if (extensionTotals.pending > 0) {
            console.log(chalk.yellow(
              `${extensionTotals.pending} close call(s) are kept but not submitted until their extra questions are asked. `
              + 'Fix the reason in the [close-call:…] lines above, then run `antseed verifier run` again this epoch.',
            ))
          }
        }
        console.log(chalk.dim(`Estimated audit cost: $${status.cost.estimatedCostUsd.toFixed(6)}`))
        // What was finished is recorded. Another round would find the same.
        responseAuthReader.failed?.throwIfAborted()
        const finalState = await loadEpochState(evidenceDir, epoch, testTiming)
        printEpochTable(epoch, finalState, models)
        for (const window of await closeFinishedWindowsRecovering({
          evidenceDir, epoch, state: finalState, secondsLeftInEpoch: epochWindow.endsAt - await clock(), timing: testTiming,
        })) {
          console.log(chalk.green(`${window.model}: audit window closed (${window.closeReason}); \`antseed verifier submit\` sends its results`))
        }
        const left = countPlan([...finalState.cells.values()].filter((cell) => (
          models.some((model) => model.toLowerCase() === cell.model.toLowerCase())
        )))
        const remaining = left.retryAuditor + left.retrySeller + left.extend + enrollmentFailures.size
        if (remaining > 0) {
          console.log(chalk.yellow(
            `Epoch ${epoch}: ${left.retryAuditor + left.retrySeller} audit(s) can be retried and ${left.extend} `
            + 'close call(s) wait for extra questions'
            + (enrollmentFailures.size > 0 ? `; ${enrollmentFailures.size} model(s) were not audited.` : '.'),
          ))
        } else if (modelsPastCutoff.size + modelsAwaitingSellers.size === 0) {
          console.log(chalk.green(`Epoch ${epoch}: every eligible seller is finished.`))
        }
        return {
          left: remaining,
          secondsLeftInEpoch: epochWindow.endsAt - await clock(),
          enrollmentFailures,
          failed: status.failures > 0 || skippedUnpriced,
          failureWaits: status.auditsCompleted + extensionTotals.extended === 0
            || retryMaterialCells(finalState).some((cell) => cell.action === 'retry' && cell.blame !== 'seller'),
          problems: auditProblems,
          ...(epochChangedTo === undefined ? {} : { epochChanged: epochChangedTo }),
        }
      } catch (error) {
        if (status) {
          status.state = 'failed'
          status.completedAt = new Date().toISOString()
          status.message = asError(error).message
          await writeVerifierStatus(evidenceDir, status).catch(() => undefined)
        }
        throw error
      } finally {
        runProgress?.finish()
        responseAuthReader?.close()
        spendReader?.close()
        await runLock.release()
      }
}

/**
 * Gives up the retries of sellers that stopped listing their model or that a run would now skip
 * (`refusal`), and takes back the ones whose seller is listed and auditable again (`decideRetryGiveUps`).
 * A stale peer list decides nothing.
 */
export async function updateRetryGiveUps(input: {
  evidenceDir: string
  epoch: string
  peers: readonly PeerInfo[]
  servicesFor: (cell: EpochCell, peer: PeerInfo) => string[]
  /**
   * Why a run would skip the seller for the cell's model although it lists it (`classifyVerificationTargetServices`:
   * priced above the model's cap, under the reputation floor, without ResponseAuth), or null when it would audit it.
   */
  refusal?: (cell: EpochCell, peer: PeerInfo, services: string[]) => string | null
  /** Close calls whose extra questions a submit has published (`loadPublishedCloseCalls`), by `pendingExtensionKey`. */
  publishedCloseCalls?: ReadonlyMap<string, PendingExtension>
  nowMs?: number
  /** A dry run's `verifier.testTiming`; without it, the rules' retry spacing. */
  timing?: TestTimingConfig | null
}): Promise<void> {
  const { evidenceDir, epoch } = input
  const nowMs = input.nowMs ?? Date.now()
  const peersFresh = nowMs - Math.max(...input.peers.map((peer) => peer.lastSeen)) <= PEER_LIST_MAX_AGE_MS
  if (!peersFresh) {
    if ((input.publishedCloseCalls?.size ?? 0) === 0) {
      console.warn(chalk.yellow('The buyer\'s peer list is out of date, so no retry is given up this run.'))
      return
    }
    console.warn(chalk.yellow('The buyer\'s peer list is out of date, so no seller that stopped listing a model is given up this run.'))
  }
  const state = await loadEpochState(evidenceDir, epoch, input.timing)
  const closedModels = new Set((await listAuditWindows(evidenceDir, epoch))
    .filter((window) => window.state === 'closed')
    .map((window) => normalized(window.model)))
  const peers = new Map(input.peers.map((peer) => [peer.peerId.toLowerCase(), peer]))
  const peerOf = (cell: EpochCell) => peers.get(cell.peerId.trim().replace(/^0x/i, '').toLowerCase())
  // First looks still to be recovered are given up like retries when their seller is gone (`recoveringFirstLooks`).
  const recovering = new Set((await recoveringFirstLooks(state, input.timing)).keys())
  const { entries, added, restored } = decideRetryGiveUps({
    timing: input.timing,
    // A confirmation of a seller whose own first look is finished is given up on its report's cell (`retryGiveUpCells`).
    cells: retryGiveUpCells(state),
    recovering: (cell) => recovering.has(epochCellKey(cell.model, cell.peerId)),
    nowSeconds: nowMs / 1_000,
    windowClosed: (cell) => closedModels.has(normalized(cell.model)),
    offersModel: peersFresh ? (cell) => {
      const peer = peerOf(cell)
      return peer !== undefined && input.servicesFor(cell, peer).some((service) => findAdvertisedService(peer, service) !== null)
    } : null,
    refusal: (cell) => {
      const peer = peersFresh ? peerOf(cell) : undefined
      return peer && input.refusal ? input.refusal(cell, peer, input.servicesFor(cell, peer)) : null
    },
    extraQuestionsPublished: (cell) => input.publishedCloseCalls?.has(pendingExtensionKey(cell.model, cell.peerId)) === true,
  })
  if (added.length + restored.length === 0) return
  await writeRetryGiveUps(evidenceDir, epoch, entries)
  const seller = (entry: RetryGiveUpV1): string => `${entry.displayName ?? 'seller'} (${entry.peerId.slice(0, 12)}…)`
  const at = new Date(nowMs).toISOString()
  for (const entry of added) {
    console.log(chalk.yellow(!entry.extraQuestionsPublished
      ? `${entry.model}: gave up on ${seller(entry)}: ${entry.reason}. It keeps its result (attempt ${entry.attempts}).`
      : entry.confirmsDiff
        ? `${entry.model}: the confirmation close call of ${seller(entry)} can't be decided: ${entry.reason}. `
          + (entry.attempts < CONFIRMATION_ATTEMPTS
            ? `The seller is audited again on new questions (attempt ${entry.attempts} of ${CONFIRMATION_ATTEMPTS} used).`
            : `Its ${CONFIRMATION_ATTEMPTS} attempts are used up, so it is submitted as UNDETERMINED.`)
        : `${entry.model}: the close call of ${seller(entry)} is finished undecided: ${entry.reason}. It is submitted as UNDETERMINED.`))
    await appendVerifierEvent(evidenceDir, epoch, { type: 'retry-given-up', epoch, ...entry, at })
  }
  for (const entry of restored) {
    console.log(chalk.cyan(`${entry.model}: ${seller(entry)} is listed again, so its retry is back on.`))
    await appendVerifierEvent(evidenceDir, epoch, { type: 'retry-restored', epoch, model: entry.model, peerId: entry.peerId, at })
  }
}

/**
 * The pending close calls whose first audit was made on a question set a submit has since retired:
 * their extra questions would be public, so they are never extended (`decideRetryGiveUps`). Decided from
 * the retired files alone, so a retired set that no longer validates still counts. Keyed as `pending`.
 */
export async function publishedCloseCallsOf(
  pending: ReadonlyMap<string, PendingExtension>,
  input: { banksDir: string; epoch: string },
): Promise<Map<string, PendingExtension>> {
  const published = new Map<string, PendingExtension>()
  for (const [key, entry] of pending) {
    const retired = await isRetiredEpochQuestionSetReference({
      banksDir: input.banksDir, model: entry.model, epoch: input.epoch, referenceId: entry.firstReferenceId,
    }).catch(() => false)
    if (retired) published.set(key, entry)
  }
  return published
}

/** What a new payment channel reserves: the running buyer's setting, or this config's when it doesn't say. */
function channelReserve(config: AntseedConfig, ofBuyer: bigint | null): bigint {
  const configured = config.payments?.maxReserveAmountUsdc
  return ofBuyer ?? (configured && /^\d+$/.test(configured) ? BigInt(configured) : DEFAULT_MAX_RESERVE_AMOUNT_USDC)
}

async function readBuyerDeposit(config: AntseedConfig, dataDir: string): Promise<BuyerDeposit> {
  const { address } = await loadCryptoContext(dataDir)
  const { available, reserved } = await createDepositsClient(config).getBuyerBalance(address)
  return { availableUsdc: available, lockedUsdc: reserved }
}

/** The sellers (lower case) the buyer has an open payment channel with. */
async function sellersWithChannel(dataDir: string): Promise<Set<string>> {
  const { address } = await loadCryptoContext(dataDir)
  const store = openChannelStore(dataDir)
  try {
    return new Set(store.getActiveChannelsByBuyer('buyer', address).map((channel) => channel.peerId.toLowerCase()))
  } finally {
    store.close()
  }
}

/**
 * What would make this run fail on the auditor's side, checked once before any build: no on-chain
 * epoch (the chain can't be reached), or a deposit too small for the new payment channels to
 * `sellerPeerIds`. Empty when the run can start. Each model's question set is checked in its lane,
 * when it's built (`collectQuestionSetProblems`).
 */
async function collectRunWideProblems(input: {
  config: AntseedConfig
  dataDir: string
  epochSource: AuditEpochWindow['source']
  reserveUsdc: bigint | null
  sellerPeerIds: readonly string[]
}): Promise<PreRunProblems> {
  const problems: string[] = []
  let shortfall: string | null = null
  let depositSufficient = false
  let chainUnreadable = input.epochSource !== 'onchain'
  if (chainUnreadable) {
    problems.push('the chain can\'t be reached (on-chain epoch unavailable), so this run\'s evidence could not be submitted. '
      + 'Check payments.crypto.rpcUrl or ANTSEED_BASE_RPC_URL')
  }

  const sellers = [...new Set(input.sellerPeerIds.map((id) => id.toLowerCase()))]
  if (sellers.length > 0 && input.config.payments?.crypto) {
    try {
      const open = await sellersWithChannel(input.dataDir)
      const { availableUsdc } = await readBuyerDeposit(input.config, input.dataDir)
      const reserveUsdc = channelReserve(input.config, input.reserveUsdc)
      shortfall = depositShortfall({
        availableUsdc,
        reserveUsdc,
        newChannelCount: sellers.filter((seller) => !open.has(seller)).length,
      })
      if (shortfall) problems.push(`deposit: ${shortfall}`)
      else depositSufficient = availableUsdc >= reserveUsdc
    } catch (error) {
      problems.push(`deposit: could not read the buyer deposit (${asError(error).message}); check the chain connection`)
      chainUnreadable ||= isRpcError(error)
    }
  }
  return { problems, depositShortfall: shortfall, depositSufficient, chainUnreadable }
}

/**
 * Why `model`'s sellers can't be asked this epoch's question set, checked in its lane once its build
 * is done: no set (with `--no-enroll`, or a submit published it), an uncalibrated or failed set, or a
 * bank whose reference evidence is missing. Empty when its audits can start.
 */
async function collectQuestionSetProblems(input: {
  config: AntseedConfig
  banksDir: string
  epoch: string
  model: string
}): Promise<string[]> {
  const { model } = input
  try {
    const set = await loadEpochQuestionSet({ banksDir: input.banksDir, model, epoch: input.epoch, config: input.config.verifier })
    if (!set) {
      return [await retiredEpochQuestionSetCount({ banksDir: input.banksDir, model, epoch: input.epoch }) > 0
        ? `${model}: a submit published the question set for epoch ${input.epoch}; run without --no-enroll to build a new one`
        : `${model}: no question set for epoch ${input.epoch} yet; run without --no-enroll to build it`]
    }
    const calibrationProblem = epochSetCalibrationProblem(set, input.config.verifier)
    if (calibrationProblem) {
      return [`${model}: the question set for epoch ${input.epoch} ${calibrationProblem}`
        + `${set.calibration ? '; the model is not audited this epoch' : '; run without --no-enroll to calibrate it'}`]
    }
    const missing = await missingBankReferenceExchanges(input.banksDir, model, input.epoch)
    if (missing.length > 0) {
      return [`${model}: the probe bank's reference evidence is missing (${missing.slice(0, 3).join(', ')}`
        + `${missing.length > 3 ? `, and ${missing.length - 3} more` : ''}), so the submission would fail after the run; `
        + 'restore the bank\'s reference-evidence folder']
    }
    return []
  } catch (error) {
    return [`${model}: the probe bank for epoch ${input.epoch} can't be used (${asError(error).message}); `
      + `move ${dirname(epochQuestionSetPath(input.banksDir, model, input.epoch))} aside and run again to build a new one`]
  }
}

function epochTimestamp(value: number): string {
  return new Date(value * 1_000).toISOString()
}

export function resolveRunModels(
  config: VerifierCLIConfig | undefined,
  modelValue: string | undefined,
  all: boolean,
  resumeManifest: VerifierRunManifestV1 | null,
): string[] {
  if (!resumeManifest) return resolveVerifierCommandModels(config, modelValue, all)
  const model = modelValue?.trim() ?? ''
  if (model && all) throw new Error('provide at most one of <model> or --all with --resume-run')
  const configured = new Set(resolveVerifierCommandModels(config, undefined, true).map((value) => value.toLowerCase()))
  const resumable = resumeManifest.modelOrder.filter((value) => configured.has(value.toLowerCase()))
  if (model) {
    const selected = resolveVerifierCommandModels(config, model, false)[0]!
    if (!resumable.some((value) => value.toLowerCase() === selected.toLowerCase())) {
      throw new Error(`resume run ${resumeManifest.runId} does not include model ${selected}`)
    }
    return [selected]
  }
  if (resumable.length === 0) throw new Error(`resume run ${resumeManifest.runId} has no audited models`)
  return resumable
}

export async function loadResumeCandidates(
  manifest: VerifierRunManifestV1,
  models: string[],
): Promise<Map<string, ResumeCandidate>> {
  const requested = new Set(models.map((model) => model.toLowerCase()))
  const candidates = new Map<string, ResumeCandidate>()
  for (const model of manifest.models) {
    if (!requested.has(model.model.toLowerCase())) continue
    const summary = JSON.parse(await readFile(model.summaryPath, 'utf8')) as ModelAuditSummaryV1
    if (summary.version !== 1 || summary.kind !== 'antseed-verifier-model-summary'
      || summary.runId !== manifest.runId || summary.epoch !== manifest.epoch) {
      throw new Error(`resume model summary is incompatible: ${model.summaryPath}`)
    }
    for (const result of summary.results) {
      // The one shared decision, never the stored status.
      const decision = auditDecision(result)
      if (decision.pending || decision.audit.verdict !== 'UNDETERMINED' || result.extension) continue
      const evidence = await verifyProxyAuditEvidenceFile(result.evidencePath, result.evidenceHash)
      candidates.set(resumeKey(model.model, result.peerId), {
        model: model.model,
        peerId: result.peerId,
        service: result.service,
        auditId: result.auditId,
        reservationAuditId: evidence.resume?.reservationAuditId
          ?? evidence.resume?.parentAuditId
          ?? result.auditId,
        evidencePath: result.evidencePath,
        evidenceHash: result.evidenceHash,
        referenceId: evidence.reference.referenceId,
        queryProfileHash: evidence.reference.queryProfileHash,
        probeIds: evidence.reference.probes.map((probe) => probe.id),
        exchanges: evidence.exchanges,
        records: sameAuditTarget(evidence, result) ? decidedRecords(evidenceRecords(evidence)) : {},
        ...(evidence.confirming ? { confirming: evidence.confirming } : {}),
      })
    }
  }
  return candidates
}

/**
 * UNDETERMINED audits from this epoch that the plan retries: the retry keeps the exchanges that
 * already succeeded and only asks the rest again, on the same probes.
 */
/** The settled tests a fresh audit of a seller carries, and the service they were asked as. */
export interface CarriedTests {
  service: string
  records: StoredCheckRecords
  /** The report the attempt they come from confirmed; null for a first look. */
  confirming: ConfirmationIdentity | null
}

/**
 * The cells both retry-material loaders read (`loadEpochCarriedTests`, `loadEpochRetryCandidates`), in one order: the
 * first looks' cells, then each report's own, kept apart so a retry resumes the attempt of the report it is for. A state
 * written before the split holds one map (`cells`), which is read as it is.
 */
function retryMaterialCells(state: EpochState): EpochCell[] {
  return state.reportCells || state.ordinaryCells
    ? [...state.ordinaryCells?.values() ?? [], ...state.reportCells?.values() ?? []]
    : [...state.cells.values()]
}

function isRetryMaterialCell(cell: EpochCell, includeGivenUp?: boolean): boolean {
  return cell.action === 'retry' || (includeGivenUp === true && cell.givenUp != null && !cell.givenUp.extraQuestionsPublished)
}

/**
 * The settled tests of this epoch's retried audits whose questions are not resumed (a close call with an extra set):
 * only the tests that decided (`decidedRecords`), for a fresh audit to carry.
 */
export async function loadEpochCarriedTests(
  state: EpochState,
  models: string[],
  options: { includeGivenUp?: boolean } = {},
): Promise<Map<string, CarriedTests>> {
  const cells = retryMaterialCells(state)
  return carriedTestsOf(cells
    .filter((cell) => isRetryMaterialCell(cell, options.includeGivenUp) && cell.result)
    .map((cell) => ({ model: cell.model, result: cell.result! })), models)
}

/** The same for `--resume-run`: its rows with an extra set, whose questions are not resumed either. */
export async function loadManifestCarriedTests(manifest: VerifierRunManifestV1, models: string[]): Promise<Map<string, CarriedTests>> {
  const rows: Array<{ model: string; result: ModelVerificationTargetResult }> = []
  for (const model of manifest.models) {
    const summary = JSON.parse(await readFile(model.summaryPath, 'utf8')) as ModelAuditSummaryV1
    for (const result of summary.results) rows.push({ model: model.model, result })
  }
  return carriedTestsOf(rows, models)
}

async function carriedTestsOf(
  rows: ReadonlyArray<{ model: string; result: ModelVerificationTargetResult }>,
  models: string[],
): Promise<Map<string, CarriedTests>> {
  const requested = new Set(models.map((model) => model.toLowerCase()))
  const carried = new Map<string, CarriedTests>()
  for (const { model: rowModel, result } of rows) {
    const decision = auditDecision(result)
    if (decision.pending || decision.audit.verdict !== 'UNDETERMINED' || !result.extension) continue
    if (!requested.has(rowModel.toLowerCase())) continue
    const model = models.find((value) => value.toLowerCase() === rowModel.toLowerCase())!
    try {
      const evidence = await verifyProxyAuditEvidenceFile(result.evidencePath, result.evidenceHash)
      // The seller and the service are the evidence's own, not only the summary's.
      if (!sameAuditTarget(evidence, result)) continue
      const records = decidedRecords(evidenceRecords(evidence))
      if (Object.keys(records).length > 0) {
        const confirming = evidence.confirming ?? summaryConfirming(result)
        carried.set(materialKey(model, result.peerId, result.service, confirming), { service: result.service, records, confirming: confirming ?? null })
      }
    } catch {
      continue
    }
  }
  return carried
}

export async function loadEpochRetryCandidates(
  state: EpochState,
  models: string[],
  options: { includeGivenUp?: boolean } = {},
): Promise<Map<string, ResumeCandidate>> {
  const requested = new Set(models.map((model) => model.toLowerCase()))
  const candidates = new Map<string, ResumeCandidate>()
  const cells = retryMaterialCells(state)
  for (const cell of cells) {
    if (!isRetryMaterialCell(cell, options.includeGivenUp) || !cell.result || cell.result.extension) continue
    const decision = auditDecision(cell.result)
    if (decision.pending || decision.audit.verdict !== 'UNDETERMINED') continue
    if (!requested.has(cell.model.toLowerCase())) continue
    const model = models.find((value) => value.toLowerCase() === cell.model.toLowerCase())!
    const result = cell.result
    let evidence: ProxyAuditEvidenceV1
    try {
      evidence = await verifyProxyAuditEvidenceFile(result.evidencePath, result.evidenceHash)
    } catch {
      continue
    }
    const confirming = evidence.confirming ?? summaryConfirming(result)
    candidates.set(materialKey(model, result.peerId, result.service, confirming), {
      model,
      peerId: result.peerId,
      service: result.service,
      auditId: result.auditId,
      reservationAuditId: evidence.resume?.reservationAuditId ?? evidence.resume?.parentAuditId ?? result.auditId,
      evidencePath: result.evidencePath,
      evidenceHash: result.evidenceHash,
      referenceId: evidence.reference.referenceId,
      queryProfileHash: evidence.reference.queryProfileHash,
      probeIds: evidence.reference.probes.map((probe) => probe.id),
      exchanges: evidence.exchanges,
      records: sameAuditTarget(evidence, result) ? decidedRecords(evidenceRecords(evidence)) : {},
      ...(confirming ? { confirming } : {}),
    })
  }
  return candidates
}

/** Keeps each resume candidate that still matches the probe bank; the others are audited afresh. */
export async function keepCompatibleResumeCandidates(input: {
  candidates: ReadonlyMap<string, ResumeCandidate>
  banksDir: string
  config?: VerifierCLIConfig
  epoch: string
}): Promise<Map<string, ResumeCandidate>> {
  const compatible = new Map<string, ResumeCandidate>()
  for (const [key, candidate] of input.candidates) {
    const one = await filterCompatibleResumeCandidates({
      candidates: new Map([[key, candidate]]), banksDir: input.banksDir, config: input.config, epoch: input.epoch, strict: false,
    })
    if (one.size > 0) compatible.set(key, candidate)
  }
  return compatible
}

/** What this run will do, given the epoch's earlier runs. */
export function printEpochPlan(
  epoch: string,
  state: EpochState,
  planned: ReadonlyArray<{ model: string; targets: ReadonlyArray<{ peer: { peerId: string }; pendingExtension?: unknown; resumeCandidate?: unknown }>; skipped: readonly unknown[]; doneCount: number; held?: readonly unknown[] }>,
  resumeCandidates: ReadonlyMap<string, ResumeCandidate>,
  /** The cell the planner used for a seller: the waiting report's own, or the first looks'. */
  cellFor: (model: string, peer: { peerId: string }) => EpochCell | undefined = (model, peer) => state.cells.get(epochCellKey(model, peer.peerId)),
): void {
  const held = planned.reduce((total, model) => total + (model.held?.length ?? 0), 0)
  const heldNote = held > 0 ? `; ${held} held after a recent DIFF, not audited this epoch` : ''
  if (state.manifests.length === 0) {
    const sellers = planned.reduce((total, model) => total + model.targets.length, 0)
    console.log(chalk.dim(`Epoch ${epoch}: no earlier run this epoch; auditing ${sellers} seller(s) planned for this run${heldNote}.`))
    return
  }
  let done = 0
  let closeCalls = 0
  let retryAuditor = 0
  let retrySeller = 0
  let fresh = 0
  for (const entry of planned) {
    done += entry.doneCount
    for (const target of entry.targets) {
      const cell = cellFor(entry.model, target.peer)
      if (target.pendingExtension) closeCalls += 1
      else if (!cell || cell.state === 'skipped') fresh += 1
      else if (cell.blame === 'auditor') retryAuditor += 1
      else retrySeller += 1
    }
  }
  const audits = retryAuditor + retrySeller + fresh
  console.log(chalk.cyan(
    `Epoch ${epoch} plan (from ${state.manifests.length} earlier run(s)): ${done} finished, `
    + `${retryAuditor} retry (our side), ${retrySeller} retry (seller or unclear, last try this epoch), `
    + `${closeCalls} close call(s) to finish, ${fresh} new${heldNote}. Running ${audits} audit(s) and ${closeCalls} follow-up(s)`
    + (resumeCandidates.size > 0 ? `; ${resumeCandidates.size} retry(s) keep their answered questions.` : '.'),
  ))
  console.log(chalk.dim('  Each seller is counted by the cell it is planned from: a waiting report\'s own attempts for a confirmation, its first looks otherwise.'))
  console.log(chalk.dim('  Use --fresh to ignore the earlier runs.'))
}

export function printEpochTable(epoch: string, state: EpochState, models: readonly string[]): void {
  const wanted = new Set(models.map((model) => model.toLowerCase()))
  const rows = epochModelRows([...state.cells.values()].filter((cell) => wanted.has(cell.model.toLowerCase())), models)
  if (rows.length === 0) return
  console.log(chalk.bold(`Epoch ${epoch}, all runs so far:`))
  const pad = (value: string | number, width: number) => String(value).padStart(width)
  console.log(`  ${'model'.padEnd(22)}${pad('SAME', 6)}${pad('DIFF', 6)}${pad('UNDET', 7)}${pad('CLOSE', 9)}${pad('FAILED', 8)}${pad('SKIPPED', 9)}${pad('LEFT', 6)}`)
  for (const row of rows) {
    console.log(`  ${row.model.padEnd(22)}${pad(row.same, 6)}${pad(row.diff, 6)}${pad(row.undetermined, 7)}`
      + `${pad(row.closeCalls, 9)}${pad(row.failed, 8)}${pad(row.skipped, 9)}${pad(row.left, 6)}`)
  }
}

/**
 * What this epoch's stopped runs asked and never wrote into their manifest, by `materialKey`. A manifest lists only
 * the models a run finished, so a stopped run's other models are read from their checkpoints, whether or not the run
 * has a manifest. A seller audited again since then keeps the later result. Of several stopped audits of one seller
 * the most complete is resumed, the earlier one on a tie: a restart never asks a seller again for another verdict.
 */
export async function loadInterruptedResumeCandidates(
  evidenceDir: string,
  epoch: string,
  models: string[],
  state: Pick<EpochState, 'manifests' | 'cells'>,
): Promise<Map<string, ResumeCandidate>> {
  const kept = new Map<string, { candidate: ResumeCandidate; answered: number; updatedAt: string }>()
  for (const model of models) {
    const finished = new Set(state.manifests
      .filter((manifest) => manifest.models.some((entry) => entry.model.toLowerCase() === model.toLowerCase()))
      .map((manifest) => manifest.runId))
    const auditsDirectory = dirname(modelAuditsDirectory(evidenceDir, epoch, model, 'run'))
    const runIds = await readdir(auditsDirectory).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return []
      throw error
    })
    for (const runId of runIds) {
      if (finished.has(runId)) continue
      const updatedAtByPath = new Map((await readModelAuditCheckpoints(join(auditsDirectory, runId)))
        .map(({ path, checkpoint }) => [path, checkpoint.updatedAt] as const))
      for (const candidate of (await loadCheckpointResumeCandidates(evidenceDir, runId, epoch, [model])).values()) {
        const updatedAt = updatedAtByPath.get(candidate.evidencePath) ?? ''
        const later = state.cells.get(epochCellKey(model, candidate.peerId))
        if (!candidate.confirming && later && (later.lastAttemptAt ?? 0) * 1_000 >= Date.parse(updatedAt)) continue
        const key = materialKey(model, candidate.peerId, candidate.service, candidate.confirming)
        const answered = candidate.exchanges.filter((exchange) => exchange.status !== 'failed').length
          + Object.keys(candidate.records ?? {}).length
        const other = kept.get(key)
        if (other && (other.answered > answered || (other.answered === answered && other.updatedAt <= updatedAt))) continue
        kept.set(key, { candidate, answered, updatedAt })
      }
    }
  }
  return new Map([...kept].map(([key, { candidate }]) => [key, candidate]))
}

export async function loadCheckpointResumeCandidates(
  evidenceDir: string,
  sourceRunId: string,
  epoch: string,
  models: string[],
): Promise<Map<string, ResumeCandidate>> {
  const candidates = new Map<string, ResumeCandidate>()
  for (const model of models) {
    const checkpoints = await readModelAuditCheckpoints(modelAuditsDirectory(evidenceDir, epoch, model, sourceRunId))
    for (const { path, checkpoint } of checkpoints) {
      if (checkpoint.runId !== sourceRunId
        || checkpoint.epoch !== epoch
        || checkpoint.model.toLowerCase() !== model.toLowerCase()
        || checkpoint.extension) continue
      // A damaged diagnostic in the file (a number canonical JSON cannot hold) is dropped before hashing, never a
      // stopped resume; a checkpoint that still cannot be hashed is not resumed.
      let evidenceHash: string
      let records = checkpoint.records
      try {
        evidenceHash = canonicalHashBytes32(checkpoint)
      } catch {
        records = withoutOrphans(checkpoint.records ?? {})
        try {
          evidenceHash = canonicalHashBytes32({ ...checkpoint, records })
        } catch {
          continue
        }
      }
      candidates.set(resumeKey(model, checkpoint.targetPeerId), {
        model,
        peerId: checkpoint.targetPeerId,
        service: checkpoint.service,
        auditId: checkpoint.auditId,
        reservationAuditId: checkpoint.reservationAuditId
          ?? checkpoint.parentAuditId
          ?? checkpoint.auditId,
        evidencePath: path,
        evidenceHash,
        referenceId: checkpoint.referenceId,
        queryProfileHash: checkpoint.queryProfileHash,
        probeIds: checkpoint.probeIds,
        exchanges: checkpoint.exchanges,
        records,
        ...(checkpoint.confirming ? { confirming: checkpoint.confirming } : {}),
      })
    }
  }
  return candidates
}

export async function filterCompatibleResumeCandidates(input: {
  candidates: ReadonlyMap<string, ResumeCandidate>
  banksDir: string
  config?: VerifierCLIConfig
  epoch: string
  strict: boolean
}): Promise<Map<string, ResumeCandidate>> {
  const compatible = new Map<string, ResumeCandidate>()
  for (const [key, candidate] of input.candidates) {
    let retired: boolean
    try {
      const loaded = await loadModelAuditReservation({
        banksDir: input.banksDir,
        model: candidate.model,
        sellerPeerId: candidate.peerId,
        auditId: candidate.reservationAuditId,
        config: input.config,
      })
      retired = loaded.retired
      if (!retired) validateResumeCandidate(candidate, loaded.reference, candidate.service, input.epoch)
    } catch (error) {
      if (input.strict) {
        // An earlier run voided it because its set was published: the same hint as for a retired set.
        if (asError(error).message.includes(RETIRED_SET_VOID_REASON)) throw new Error(retiredResumeMessage(candidate.auditId))
        throw new Error(
          `resume audit ${candidate.auditId} is incompatible with the active probe bank: ${asError(error).message}`,
        )
      }
      return new Map()
    }
    if (retired) {
      // A submit published its questions: the seller is audited again on the current set, from the start.
      if (input.strict) throw new Error(retiredResumeMessage(candidate.auditId))
      await voidRetiredReservation(input.banksDir, candidate)
      continue
    }
    compatible.set(key, candidate)
  }
  return compatible
}

function retiredResumeMessage(auditId: string): string {
  return `resume audit ${auditId} was asked on a question set a submit has published since, so it can't be `
    + 'resumed; run without --resume-run and the seller is audited again on new questions'
}

/** Voids a retry's reservation on a published question set, so the ledger doesn't show it as active. */
async function voidRetiredReservation(banksDir: string, candidate: Pick<ResumeCandidate, 'model' | 'peerId' | 'reservationAuditId'>): Promise<void> {
  await voidModelAuditReference({
    banksDir, model: candidate.model, sellerPeerId: candidate.peerId, auditId: candidate.reservationAuditId,
    reason: RETIRED_SET_VOID_REASON,
  })
}

export function validateResumeCandidate(
  candidate: ResumeCandidate,
  reference: KbfReferenceV1,
  liveService: string,
  epoch: string,
): void {
  if (candidate.service.toLowerCase() !== liveService.toLowerCase()
    || candidate.peerId.trim() === '') {
    throw new Error(`resume audit ${candidate.auditId} seller or service mismatch`)
  }
  if (candidate.referenceId !== reference.referenceId
    || candidate.queryProfileHash !== queryProfileHash(reference.queryProfile)
    || candidate.probeIds.length !== reference.probes.length
    || candidate.probeIds.some((probeId, index) => probeId !== reference.probes[index]?.id)) {
    throw new Error(`resume audit ${candidate.auditId} reference or query profile mismatch for epoch ${epoch}`)
  }
}

function resumeKey(model: string, peerId: string): string {
  return `${model.trim().toLowerCase()}\u0000${peerId.trim().toLowerCase()}`
}

function countOutcomeReasons(
  ...groups: Array<Array<{ outcomeReason?: { code: string } | null }>>
): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const entry of groups.flat()) incrementReasonCount(counts, entry.outcomeReason)
  return counts
}

function incrementReasonCount(
  counts: Record<string, number> | undefined,
  reason?: { code: string } | null,
): void {
  if (!counts || !reason) return
  counts[reason.code] = (counts[reason.code] ?? 0) + 1
}

function decrementReasonCount(
  counts: Record<string, number> | undefined,
  reason?: { code: string } | null,
): void {
  if (!counts?.[reason?.code ?? '']) return
  counts[reason!.code]! -= 1
  if (counts[reason!.code] === 0) delete counts[reason!.code]
}
