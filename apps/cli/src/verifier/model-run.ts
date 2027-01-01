import { randomInt, randomUUID } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { basename, join } from 'node:path'
import {
  KBF_AUDIT_VERIFY_OPTIONS,
  KBF_COVERAGE_RULE,
  KBF_LOW_COVERAGE_RETRIES,
  KBF_PROMPT_VARIANT_IDS,
  KBF_OPTIONAL_SAMPLING_FIELDS,
  buildKbfChatRequestBody,
  isKbfThinkingSuppressionRejection,
  type KbfThinkingSuppression,
  canonicalHashBytes32,
  isKbfSamplingFieldRejection,
  computeMatchVector,
  hasMissingKbfAnswers,
  queryProfileHash,
  isKbfTokenLimitFinishReason,
  kbfResponseFinishReason,
  reportedReasoningTokens,
  billedOutputTokensOf,
  reasoningShownInReply,
  verifyKbf,
  type FingerprintStats,
  type KbfProbe,
  type KbfReferenceV1,
  type KbfVerdictStats,
} from '@antseed/fingerprints'
import {
  advertisedPeerDefaultPricing,
  CONNECTION_CAPABILITY_RESPONSE_AUTH_V1,
  decodeHttpRequest,
  decodeHttpResponse,
  isRequestFreeByPrice,
  isServiceHealthFailing,
  resolveAdvertisedSessionPricing,
  selectLowestPricedNetworkServiceOffer,
  trustScore,
  type PeerInfo,
  type SerializedHttpRequest,
  type StoredResponseAuth,
  type TokenPricingUsdPerMillion,
} from '@antseed/node'
import { WORKER_E2E_CAPABILITY, workerE2EProviderCapability } from '@antseed/node/worker-e2e'
import { parseRunningBuyerSettings, type RunningBuyerSettings } from './buyer-settings.js'
import { auditedServiceNames } from './audited-models.js'
import {
  ALL_TESTS_FORMAT, QUESTIONS_CHECK, earliestAuditorTime, inactiveChecks, noRecordEntries, readingsOfEvidence, recordsOf, withoutOrphans,
  type AuditCheckId, type InactiveTest, type CheckRecords, type CheckScreens, type CheckSlot, type CheckSummaries, type ConfirmationIdentity, type ListedCheck, type RecordCheck,
  type StoredCheckRecords,
} from './audit-checks.js'
import { AuditNotStarted, type MethodScreen, type SellerAudit, type SellerAuditStart } from './audit-method.js'
import { asSuppression, needsSellerDiscovery, referenceDiscoveryStrategy, requestApiOf, requestCarries, resolveThinking, type ThinkingSetting } from './audit-thinking.js'
import { settleAuditVerdict } from './close-call.js'
import { parsePersistedPeers } from '../proxy/buyer-proxy.js'
import { detectRequestServiceApiProtocol, type ServiceApiProtocol } from '@antseed/api-adapter'
import { findAdvertisedServiceOffer, findAdvertisedServiceProtocols, findExactAdvertisedServiceOffer, resolvePeerRoutePlan, type PeerProtocolRoutePlan } from '../proxy/routing.js'
import { BILLING_NATIVE_PROTOCOLS, billingPathOf, chooseBillingVariant } from './methods/billing/billing-prompts.js'
import { keepsCarriedBillingRecord } from './methods/billing/method.js'
import { createIdleBudgetTracker, type IdleBudgetTracker } from './methods/shared/seller-clock.js'
import { auditPriceRejection, type AuditPriceCap } from './audit-price.js'
import { kbfAuditBatches } from './kbf-batching.js'
import {
  addAuditCostSummaries,
  costOfRequests,
  deriveProxyAuditId,
  parseProxyAuditExchangeCost,
  requestCountOf,
  summarizeAuditExchangeCosts,
  writeProxyAuditEvidence,
  writeProxyAuditSkipEvidence,
  type AuditCostSummaryV1,
  type ProxyAuditEvidenceExchangeV1,
  type ProxyAuditEvidenceV1,
  type ProxyAuditSkipEvidenceV1,
  type SellerThinkingDiscoveryAttemptV1,
  type SellerThinkingDiscoveryV1,
  type VerificationSkipCode,
} from './proxy-evidence.js'
import {
  THINKING_DISCOVERY_PROBES,
  THINKING_DISCOVERY_TIMEOUT_MS,
  THINKING_REFERENCE_FIRST_RULE,
  THINKING_TABLE_RULE,
  ThinkingDiscoveryError,
  chatStrategyForLevel,
  checkThinkingSetting,
  discoverThinkingSuppression,
  type ThinkingDiscoveryProbe,
  type ThinkingStrategyRequest,
} from './thinking-suppression.js'
import { auditThinkingForBank } from './audit-thinking-table.js'
import { readOutput } from './methods/shared/output-usage.js'
import { withAuditReader, type ResponseAuthReader } from './response-auth-reader.js'
import type { TokenizerPrecheckSeller } from './methods/tokens/tokenizer-precheck.js'
import { METHODS } from './methods/index.js'
import { advertisedServices, findAdvertisedService } from './service-discovery.js'
import { mapWithAdaptiveConcurrency, type AuditTaskLimiter } from './audit-concurrency.js'
import { readJsonIfExists, writeJsonAtomic } from './atomic-files.js'
import {
  sanitizeOutcomeSummary,
  withBatchCounts,
  type VerificationOutcomeReasonV1,
} from './outcome-reason.js'
import { asError, peerComparisonKey, sleep } from './utils.js'
import { extractCompletionText, scoreQuestionBatch } from './question-scoring.js'

// Kept at their old path for the readers that import them from here.
export { extractCompletionText, scoreQuestionBatch }

const PROBE_REQUEST_ATTEMPTS = 5
const PROBE_RETRY_BASE_DELAY_MS = 1_000
const PROBE_RETRY_MAX_DELAY_MS = 30_000

class VerificationSkipSignal extends Error {
  constructor(
    readonly code: VerificationSkipCode,
    readonly reason: string,
    readonly outcomeReason: VerificationOutcomeReasonV1,
    readonly exchange: ProxyAuditEvidenceExchangeV1,
  ) {
    super(reason)
  }
}

class VerificationTerminalTransientSignal extends Error {
  constructor(readonly exchange: ProxyAuditEvidenceExchangeV1) {
    super(exchange.outcomeReason?.summary ?? exchange.failureReason ?? 'transient audit failure')
  }
}

function exportedResponseAuthRecord(record: StoredResponseAuth): Omit<StoredResponseAuth, 'requestPreimage' | 'responsePreimage'> {
  const { requestPreimage: _requestPreimage, responsePreimage: _responsePreimage, ...exported } = record
  return exported
}

/**
 * When a seller audit gives up: after `idleMs` of waiting on the seller without an answered batch, or
 * `maxMs` after its first request. A slow seller that keeps answering finishes its batches; a fixed
 * total cut off honest reasoning models whose 16 to 23 batches take 30 to 90 seconds each.
 *
 * The idle clock runs only while a batch request is out to the seller. Time the auditor spends on its
 * own work between batches (writing the checkpoint, waiting for a slot in the run's shared batch
 * limiter) is not the seller's silence and does not count against it.
 *
 * The total clock runs from the first request on, except while the auditor waits on purpose (`offClock`, the
 * billing check's pauses between calls) with no request out: a seller is never cut off for the auditor's own pauses.
 */
class LazyAuditDeadline {
  readonly controller = new AbortController()
  private readonly idle: IdleBudgetTracker
  private maxTimer: ReturnType<typeof setTimeout> | null = null
  private cause: 'idle' | 'max' | null = null
  /** The total time left as of `maxRunningSince`, or as of now while the total clock is stopped. */
  private maxLeftMs: number
  private maxRunningSince: number | null = null
  private maxStarted = false
  private maxPauses = 0
  private closed = false

  constructor(readonly idleMs: number, readonly maxMs: number) {
    this.idle = createIdleBudgetTracker(idleMs, () => this.abort('idle'))
    this.maxLeftMs = maxMs
  }

  /** A batch request goes out to the seller: the idle clock runs while any request is out. */
  start(): AbortSignal {
    if (this.closed || this.controller.signal.aborted) return this.controller.signal
    this.maxStarted = true
    this.idle.start()
    this.syncMaxTimer()
    return this.controller.signal
  }

  /**
   * A batch request came back. An answered batch gives the seller another `idleMs` for the next one;
   * once no request is out the idle clock pauses until the next one goes out.
   */
  finish(answered: boolean): void {
    if (this.idle.inFlight === 0 || this.controller.signal.aborted) return
    this.idle.finish(answered)
    this.syncMaxTimer()
  }

  /** Runs `fn`, a wait the auditor makes on purpose, with the total clock stopped while no request is out. */
  async offClock<T>(fn: () => Promise<T>): Promise<T> {
    this.maxPauses += 1
    this.syncMaxTimer()
    try {
      return await fn()
    } finally {
      this.maxPauses = Math.max(0, this.maxPauses - 1)
      this.syncMaxTimer()
    }
  }

  /**
   * A signal for optional work (the echo check's fixed amount alone): it fires with the audit's, or once only
   * `reserveMs` of the audit's total time is left, so that the questions keep it.
   */
  spare(reserveMs: number): AbortSignal {
    const left = this.maxRunningSince === null ? this.maxLeftMs : this.maxLeftMs - Math.max(0, performance.now() - this.maxRunningSince)
    return AbortSignal.any([this.controller.signal, AbortSignal.timeout(Math.floor(Math.max(0, left - reserveMs)))])
  }

  /** Why the audit stopped, for its outcome reason. */
  describe(): string {
    return this.cause === 'max'
      ? `${AUDIT_MAX_TIME_TEXT} ${this.maxMs}ms`
      : `${AUDIT_IDLE_TEXT} ${this.idleMs}ms`
  }

  /** Ends the clock for good: no timer is armed after it. */
  close(): void {
    this.closed = true
    this.idle.close()
    if (this.maxTimer) clearTimeout(this.maxTimer)
    this.maxTimer = null
  }

  /**
   * Runs the total clock once the first request went out, while a request is out or no wait of the auditor's is on,
   * and stops it otherwise, keeping the time it had left.
   */
  private syncMaxTimer(): void {
    if (this.closed) return
    const run = this.maxStarted && !this.controller.signal.aborted && (this.idle.inFlight > 0 || this.maxPauses === 0)
    if (run && !this.maxTimer) {
      if (this.maxLeftMs <= 0) {
        this.abort('max')
        return
      }
      this.maxRunningSince = performance.now()
      this.maxTimer = setTimeout(() => this.abort('max'), this.maxLeftMs)
    } else if (!run && this.maxTimer) {
      clearTimeout(this.maxTimer)
      this.maxTimer = null
      if (this.maxRunningSince !== null) {
        this.maxLeftMs = Math.max(0, this.maxLeftMs - Math.max(0, performance.now() - this.maxRunningSince))
        this.maxRunningSince = null
      }
    }
  }

  private abort(cause: 'idle' | 'max'): void {
    if (this.controller.signal.aborted) return
    this.cause = cause
    this.close()
    this.controller.abort()
  }
}

/** Outcome text of an audit stopped because the seller answered nothing for the idle limit. */
export const AUDIT_IDLE_TEXT = 'seller sent no answer for'
/** Outcome text of an audit stopped at its total time limit (the auditor's limit, not the seller's fault). */
export const AUDIT_MAX_TIME_TEXT = 'seller audit reached its time limit of'
/** Default total time limit of one seller audit. */
export const DEFAULT_AUDIT_MAX_TIMEOUT_MS = 60 * 60_000

export interface BuyerProxySnapshot {
  baseUrl: string
  statePath: string
  pid: number
  peers: PeerInfo[]
  /** The limits the running buyer enforces; null when it did not record them (an older build). */
  settings?: RunningBuyerSettings | null
  /** When the running buyer started (milliseconds); null when it did not record it (an older build). */
  startedAt?: number | null
}

/**
 * What a seller's audit runs in. Each test's own screen for the model and run is under its slot, a member of
 * `CheckScreens`, where each is described; a slot is absent when its test does not run.
 */
export interface ProxyVerificationContext extends Partial<CheckScreens> {
  /** The audited model's price cap, held to the native offers a test is pinned to; named in every context. */
  priceCap: AuditPriceCap | undefined
  proxy: BuyerProxySnapshot
  evidenceDir: string
  checkpointRootDir?: string
  /**
   * A side file a test's screen wrote beside the model's audits this run (`MethodEnv.report`), as written; null when
   * there is none. Without it the file is read from `checkpointRootDir`.
   */
  runFile?: (name: string) => Promise<unknown>
  requestTimeoutMs: number
  /** How long a seller audit waits for its next answered batch before it gives up. */
  auditTimeoutMs: number
  /** The longest a seller audit may take in total; defaults to `DEFAULT_AUDIT_MAX_TIMEOUT_MS`. */
  auditMaxTimeoutMs?: number
  responseAuthReader: ResponseAuthReader
  batchConcurrency: number
  batchConcurrencyPromotionLatencyMs: number
  batchLimiter: AuditTaskLimiter
  fetchFn?: typeof fetch
  sleepFn?: (delayMs: number) => Promise<void>
  randomFn?: () => number
  writeCheckpoint?: (path: string, checkpoint: ModelAuditCheckpointV1) => Promise<void>
  /**
   * When set, each audit first discovers how to turn off the seller's hidden reasoning, as the KBF
   * reference code does for every endpoint it queries, and sends the batches that way (see
   * `SellerThinkingDiscoveryV1`). Shared by one run, keyed by seller and service, so a seller's
   * extra sets reuse its discovery. Without it, sellers get the reference's suppression.
   */
  sellerThinking?: Map<string, Promise<SellerThinkingDiscoveryV1>>
}

/** What a seller's batch requests carry: its thinking suppression, token budget and timeout. */
interface SellerRequestSettings {
  queryProfile: KbfReferenceV1['queryProfile']
  thinking: KbfThinkingSuppression | null
  maxTokens: number
  requestTimeoutMs: number
}

/**
 * Shared by one seller audit: once the seller refuses the sampling fields or the
 * thinking suppression, later batches leave them out.
 */
interface AuditSamplingState {
  omit: boolean
  omitThinking?: boolean
}

export interface ModelVerificationResumeInput {
  parentAuditId: string
  reservationAuditId: string
  parentEvidenceHash: string
  exchanges: ProxyAuditEvidenceExchangeV1[]
  /** The test records an earlier attempt of this audit finished: they are carried, never asked again. */
  records?: StoredCheckRecords
}

/**
 * A running audit's state on disk, so an interrupted audit resumes without asking anything twice. Version 2 also
 * holds the finished test records; a version 1 checkpoint (written before every test ran in one audit) is not
 * resumed: its audit restarts clean.
 */
export interface ModelAuditCheckpointV1 {
  version: 2
  kind: 'antseed-verifier-audit-checkpoint'
  auditId: string
  parentAuditId: string | null
  reservationAuditId?: string
  /** Set on checkpoints of a close-call extension set, which a resume never repairs as a first check. */
  extension?: true
  /** The report a confirmation answers: a resume keeps to it. */
  confirming?: ConfirmationIdentity
  runId: string
  epoch: string
  model: string
  targetPeerId: string
  service: string
  referenceId: string
  queryProfileHash: string
  probeIds: string[]
  exchanges: ProxyAuditEvidenceExchangeV1[]
  /** The tests this audit finished so far. */
  records: StoredCheckRecords
  updatedAt: string
}

/**
 * One seller's result in an audit's summary. Each test's summary is under its slot, a member of `CheckSummaries`,
 * where each is described; a slot is absent when its test did not run.
 */
export interface ModelVerificationTargetResult extends Partial<CheckSummaries> {
  peerId: string
  displayName: string | null
  agentId: string | null
  service: string
  status: 'SAME' | 'DIFF' | 'UNDETERMINED'
  outcomeReason?: VerificationOutcomeReasonV1 | null
  /**
   * Unix seconds of the earliest request of this set on the auditor's own clock (`earliestAuditorTime`); null when none
   * has a time. The planner reads it for "fresh"; absent on summaries written before it, which are never fresh.
   */
  firstRequestAt?: number | null
  /**
   * The questions' own verdict, after any close call (`extension-round.ts`). `status` is the audit's verdict over
   * every test (`settleAuditVerdict`): DIFF when any test flagged, whatever the questions said.
   */
  questionsStatus?: 'SAME' | 'DIFF' | 'UNDETERMINED'
  /** The questions' own outcome reason; `outcomeReason` is the audit's (an undecided confirmation's, for one). */
  questionsOutcomeReason?: VerificationOutcomeReasonV1 | null
  /** The tests this audit repeats for another auditor's waiting DIFF (`confirming`); absent on a first look. */
  confirming?: AuditCheckId[]
  /** The chain time of the report it confirms: with `confirming`, which report this is. */
  confirmingReportedAt?: number
  /**
   * The tests that are not active for the model in this audit's run, with why (`inactiveChecks` of its evidence): every
   * other test must pass for a SAME. Absent on a summary written before it, whose verdict only the questions decide.
   */
  inactive?: InactiveTest[]
  /**
   * Set by the epoch submission on another report's own result it offers beside the seller's latest: submit sends it
   * only when the confirmation decision sends it for the report waiting now.
   */
  offeredAsAlternate?: true
  /**
   * Set by the epoch submission on a confirmation for both contracts that decided one contract's report and left the
   * other's open (`partlyDecidedConfirmation`): only the decided part is sent.
   */
  openPartHeld?: true
  /** An undecided confirmation's cause when it was the auditor's own (`outcomeReason` says `confirmation_undecided`). */
  undecidedCause?: VerificationOutcomeReasonV1 | null
  /**
   * A close call whose extra set will not be asked: in the run, beside a flag of another test (a flagged result never
   * waits across runs); at submit, when its window closed or its extra questions were published. Its questions are
   * undecided, and the closure is published (`questionsClosed`).
   */
  closeCallClosed?: { reason: string }
  /**
   * This audit answered another auditor's DIFF on this service waiting for this auditor's
   * confirmation. An UNDETERMINED from a seller failure is then audited again before it is
   * submitted (see `CONFIRMATION_ATTEMPTS`). Local only; not part of the submitted evidence.
   */
  confirmsDiff?: boolean
  auditId: string
  parsedProbeCount: number
  probeCount: number
  correctProbeCount: number
  incorrectProbeCount: number
  correctRate: number | null
  requestCount: number
  cost: AuditCostSummaryV1
  cumulativeCost?: AuditCostSummaryV1
  evidencePath: string
  evidenceHash: string
  /**
   * Close-call rule this first audit is decided by (`kbf-extension-v2`: up to two extra sets;
   * `kbf-extension-v1`: one). Absent on audits from before close calls were extended (and with
   * `verifier.closeCallExtensions = 0`): those keep the single-look rule.
   */
  decisionRule?: 'kbf-extension-v1' | 'kbf-extension-v2'
  /** The coverage rule this set's look was decided by, as its evidence names it; absent on older sets. */
  coverageRule?: 'kbf-coverage-v1'
  /** This set's own KBF statistics, as in its evidence file. */
  stats?: FingerprintStats
  /** False when a successful batch lacked verified ResponseAuth (the set's verdict is then UNDETERMINED). */
  responseAuthVerified?: boolean
  /**
   * Extra set of never-seen probes asked after a close-call first audit; `status` above is then the
   * verdict on both sets pooled.
   */
  extension?: ModelVerificationExtensionV1
  /**
   * Second extra set (`kbf-extension-v2`), asked when the first set pooled with `extension` was
   * still a close call; its `pooled` is the look over all three sets.
   */
  extension2?: ModelVerificationExtensionV1
  /**
   * Set on a close-call first audit whose extension could not run. Nothing is submitted for it; the
   * next `verifier run` in the same epoch extends it without repeating the first audit.
   */
  extensionPending?: { reason: string; since: string }
}

export interface ModelVerificationExtensionV1 {
  rule: 'kbf-extension-v1' | 'kbf-extension-v2'
  auditId: string
  /** The extra set's own earliest request (`earliestAuditorTime`, seconds); absent on sets pooled before it was kept. */
  firstRequestAt?: number | null
  /** The extension set's own single-set verdict (never used on its own). */
  status: 'SAME' | 'DIFF' | 'UNDETERMINED'
  referenceId: string
  probeCount: number
  parsedProbeCount: number
  correctProbeCount: number
  responseAuthVerified: boolean
  /** This extra set's own KBF statistics, as in its evidence file (absent on `kbf-extension-v1` records). */
  stats?: FingerprintStats
  cost: AuditCostSummaryV1
  evidencePath: string
  evidenceHash: string
  firstLook: { status: 'SAME' | 'DIFF' | 'UNDETERMINED'; pValue: number | null }
  /**
   * The look over the first set and every extra set up to this one. `extendNext` is true when that
   * look was still a close call and one more set decides (`verdict` is then UNDETERMINED).
   */
  pooled: KbfVerdictStats & { verdict: 'SAME' | 'DIFF' | 'UNDETERMINED'; verdictReason: string | null; extendNext?: boolean }
}

export interface ModelVerificationFailure {
  peerId: string
  displayName?: string | null
  agentId: string | null
  service: string
  status: 'FAILED'
  reason: string
  outcomeReason?: VerificationOutcomeReasonV1
  /**
   * Set when a test did not start the audit (`AuditNotStarted`), to that test's slot: the auditor's attempt, with nothing
   * asked of the seller. Absent on a failure written before this mark, which is read by its text.
   */
  notStartedBy?: CheckSlot
  /** A failed confirmation: the report it was for (`confirmationReportKey`), so the attempt counts for that report. */
  confirming?: AuditCheckId[]
  confirmingReportedAt?: number
  /** Set by the epoch submission on a confirmation held to be audited again: a hold for its report, not a failure. */
  confirmationHeld?: true
}

export interface ModelVerificationSkip {
  peerId: string
  displayName: string | null
  agentId: string | null
  service: string
  status: 'SKIPPED'
  code: VerificationSkipCode
  reason: string
  outcomeReason?: VerificationOutcomeReasonV1
  source: 'preflight' | 'runtime'
  auditId: string | null
  evidencePath: string | null
  evidenceHash: string | null
  /** Set when a tokenizer pre-check ran before the seller was skipped: the requests it sent and what they cost. */
  requestCount?: number
  cost?: AuditCostSummaryV1
  /** A skipped confirmation: the report it was for, so the attempt counts for that report. */
  confirming?: AuditCheckId[]
  confirmingReportedAt?: number
}

/**
 * What an attempt on a target sends: `full` the questions and every test (the billing check's native probes among
 * them), `extension` only the extra questions of a pending close call, or `no-billing` a repair whose billing record
 * is already retained and kept, neither of which sends any native billing probe.
 */
export type VerificationTargetWork = 'full' | 'extension' | 'no-billing'

export interface VerificationTargetPolicy {
  minReputation: number
  /** The audited model's reference price times `auditPriceRatio`; sellers above it are skipped. */
  priceCap: AuditPriceCap
  /**
   * Whether the run's billing check is on (`verifier.billing`); on when left unset. The billing check pays the
   * seller's native offer, so only then is that offer held to the cap and refused when invalid. When it is off no
   * native billing probe is sent, and an invalid or above-cap native offer does not keep the seller from the other checks.
   */
  billingEnabled?: boolean
  /**
   * What the attempt sends; `full` when left unset. A question-only `extension` or a `no-billing` repair that already
   * retains a kept billing record sends no billing probe, so its native offer is not read either, while the offer its
   * questions are asked on is held to the cap as always.
   */
  work?: VerificationTargetWork
}

export async function loadBuyerProxySnapshot(dataDir: string): Promise<BuyerProxySnapshot> {
  const statePath = join(dataDir, 'buyer.state.json')
  let parsed: {
    state?: unknown
    pid?: unknown
    port?: unknown
    discoveredPeers?: unknown
    settings?: unknown
    startedAt?: unknown
  }
  try {
    parsed = JSON.parse(await readFile(statePath, 'utf8')) as typeof parsed
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`buyer proxy state not found at ${statePath}; start antseed buyer first`)
    }
    throw new Error(`invalid buyer proxy state at ${statePath}: ${asError(error).message}`)
  }
  if (parsed.state !== 'connected') throw new Error('buyer proxy is not connected; start antseed buyer first')
  if (!Number.isInteger(parsed.pid) || Number(parsed.pid) <= 0 || !isProcessAlive(Number(parsed.pid))) {
    throw new Error('buyer proxy state is stale; start antseed buyer first')
  }
  if (!Number.isInteger(parsed.port) || Number(parsed.port) < 1 || Number(parsed.port) > 65_535) {
    throw new Error('buyer proxy state has an invalid port')
  }
  const peers = parsePersistedPeers(parsed)
  if (peers.length === 0) throw new Error('buyer proxy has no live discovered peers')
  return {
    baseUrl: `http://127.0.0.1:${String(parsed.port)}`,
    statePath,
    pid: Number(parsed.pid),
    peers,
    settings: parseRunningBuyerSettings(parsed.settings),
    startedAt: typeof parsed.startedAt === 'number' ? parsed.startedAt : null,
  }
}

type TargetEligibility =
  | { eligible: true; service: string }
  | { eligible: false; code: 'model_not_advertised'; service: null; reason: string }
  | {
    eligible: false
    code: 'missing_response_auth' | 'reputation_below_minimum' | 'price_above_reference' | 'policy_rejected'
    service: string
    reason: string
  }

type SharedEligibility =
  | { eligible: true; service: string; matchedService: string }
  | Extract<TargetEligibility, { eligible: false }>

/**
 * Shared target eligibility independent of route pricing: model advertisement,
 * ResponseAuth capability, and buyer trust/reputation floor.
 */
function checkSharedTargetEligibility(
  peer: PeerInfo,
  normalizedModel: string,
  policy: VerificationTargetPolicy,
): SharedEligibility {
  const match = findAdvertisedService(peer, normalizedModel)
  if (!match) {
    return { eligible: false, code: 'model_not_advertised', service: null, reason: 'model not advertised' }
  }
  const service = match.advertised
  if (!peer.capabilities?.includes(CONNECTION_CAPABILITY_RESPONSE_AUTH_V1)) {
    return {
      eligible: false,
      code: 'missing_response_auth',
      service,
      reason: `missing ${CONNECTION_CAPABILITY_RESPONSE_AUTH_V1}`,
    }
  }

  const reputation = trustScore(peer) ?? peer.reputationScore ?? 0
  if (reputation < policy.minReputation) {
    return {
      eligible: false,
      code: 'reputation_below_minimum',
      service,
      reason: `peer reputation ${reputation} is below buyer minimum ${policy.minReputation}`,
    }
  }

  return { eligible: true, service, matchedService: match.service }
}

/**
 * Shared validation of a resolved advertised offer against the audit price cap: rejects
 * missing or invalid advertised prices with `policy_rejected`, and over-cap prices with `price_above_reference`.
 */
function rejectAdvertisedPrice(
  offer: ResolvedOffer,
  service: string,
  cap: AuditPriceCap,
): Extract<TargetEligibility, { eligible: false }> | null {
  if (!offer || offer.kind === 'invalid') {
    return {
      eligible: false,
      code: 'policy_rejected',
      service,
      reason: offer?.kind === 'invalid'
        ? `the advertised price for ${service} is invalid (${offer.problem}), so the buyer refuses it · not audited`
        : `could not read a valid advertised price for ${service}`,
    }
  }
  const priceRejection = auditPriceRejection(offer.offer, cap)
  return priceRejection ? { eligible: false, code: 'price_above_reference', service, reason: priceRejection } : null
}

const COLONY_POOL_UNAUDITED_REASON = 'colony pool worker encryption is not audited'

/**
 * True when a request routed to `provider` for `normalizedService` on `peer` would be encrypted to
 * a colony-pool worker (`peerServiceUsesWorkerE2E` in `@antseed/buyer-core`). Plaintext services on
 * a mixed peer stay auditable so announcing `colony-pool-e2e.v2` alone cannot skip audits.
 */
function routeUsesWorkerE2E(
  peer: PeerInfo,
  provider: string | null | undefined,
  normalizedService: string,
): boolean {
  const capabilities = peer.capabilities ?? []
  if (!capabilities.includes(WORKER_E2E_CAPABILITY)) return false
  if (!provider) return true
  if (capabilities.includes(workerE2EProviderCapability(provider))) return true
  return !providerOfferFor(peer, provider, normalizedService).listsService
}

/**
 * Price gate for pinned native billing probes (the billing check and its witnesses):
 * resolves the native offer the probes name their provider for (`planNativeBillingRoute`)
 * and holds it to the audit cap. When `witnessOnly` is true, a peer announcing protocols without a resolvable native route is refused; minimal
 * protocol-less fixtures fall back to their advertised offer.
 */
function checkNativeBillingRoutePriceGate(
  peer: PeerInfo,
  service: string,
  matchedService: string,
  policy: VerificationTargetPolicy,
  witnessOnly = false,
): Extract<TargetEligibility, { eligible: false }> | null {
  const protocols = preferredBillingProtocols(peer, service)
  const { plan, offer: nativeAdvertised } = resolveNativeBillingOffer(peer, service, protocols)
  if (plan && routeUsesWorkerE2E(peer, plan.provider, (plan.serviceId ?? matchedService).trim().toLowerCase())) {
    return { eligible: false, code: 'policy_rejected', service, reason: COLONY_POOL_UNAUDITED_REASON }
  }
  if (nativeAdvertised?.kind === 'invalid') {
    return {
      eligible: false,
      code: 'policy_rejected',
      service,
      reason: `the advertised price of the native offer for ${service} is invalid (${nativeAdvertised.problem}), so the buyer refuses it · not audited`,
    }
  }
  if (nativeAdvertised?.kind === 'valid') {
    const nativeRejection = auditPriceRejection(nativeAdvertised.offer, policy.priceCap)
    if (nativeRejection) {
      return { eligible: false, code: 'price_above_reference', service, reason: `native offer: ${nativeRejection}` }
    }
    return null
  }
  if (!witnessOnly) return null
  if (!plan || plan.serviceId || protocols.length > 0) {
    return {
      eligible: false,
      code: 'policy_rejected',
      service,
      reason: `could not read a valid native offer price for ${service}`,
    }
  }
  const fallback = resolveAdvertisedOfferWithProvider(peer, matchedService)
  if (routeUsesWorkerE2E(peer, fallback.provider, matchedService)) {
    return { eligible: false, code: 'policy_rejected', service, reason: COLONY_POOL_UNAUDITED_REASON }
  }
  return rejectAdvertisedPrice(fallback.offer, service, policy.priceCap)
}

function classifyBillingWitness(
  peer: PeerInfo,
  normalizedModel: string,
  policy: VerificationTargetPolicy,
): TargetEligibility {
  const shared = checkSharedTargetEligibility(peer, normalizedModel, policy)
  if (!shared.eligible) return shared
  const nativeRejection = checkNativeBillingRoutePriceGate(peer, shared.service, shared.matchedService, policy, true)
  return nativeRejection ?? { eligible: true, service: shared.service }
}

export function classifyVerificationTarget(
  peer: PeerInfo,
  normalizedModel: string,
  policy: VerificationTargetPolicy,
): TargetEligibility {
  const shared = checkSharedTargetEligibility(peer, normalizedModel, policy)
  if (!shared.eligible) return shared

  const chatRoute = resolvePlannedChatRoute(peer, shared.service, shared.matchedService)
  if (routeUsesWorkerE2E(peer, chatRoute.provider, chatRoute.normalizedService)) {
    return { eligible: false, code: 'policy_rejected', service: shared.service, reason: COLONY_POOL_UNAUDITED_REASON }
  }
  const chatRejection = rejectAdvertisedPrice(chatRoute.offer, shared.service, policy.priceCap)
  if (chatRejection) return chatRejection

  // The billing check probes the seller in its own API, on the offer that route is dispatched to: the audit pays that
  // offer's price, so it is held to the same cap, and an invalid one is refused as the buyer refuses it. When billing
  // is off, on a question-only extension, or on a repair retaining a kept billing record, that offer is never paid, so
  // it is not read.
  if (policy.billingEnabled !== false && policy.work !== 'extension' && policy.work !== 'no-billing') {
    const nativeRejection = checkNativeBillingRoutePriceGate(peer, shared.service, shared.matchedService, policy, false)
    if (nativeRejection) return nativeRejection
  }

  return { eligible: true, service: shared.service }
}

function classifyPeerServices(
  peer: PeerInfo,
  services: readonly string[],
  classify: (service: string) => TargetEligibility,
): TargetEligibility {
  const names = services
    .map((service) => service.trim().toLowerCase())
    .filter((service, index, all) => service.length > 0 && all.indexOf(service) === index)
  // A listing under one of the model's exact names wins over another spelling of it, whatever the
  // order of the names: only if the peer lists none of them is a canonical spelling matched.
  const advertised = advertisedServices(peer)
  const exact = names.filter((name) => advertised.has(name))
  let firstRejection: Extract<TargetEligibility, { eligible: false }> | null = null
  for (const name of exact.length > 0 ? exact : names) {
    const candidate = classify(name)
    if (candidate.eligible) return candidate
    if (firstRejection === null && candidate.code !== 'model_not_advertised') {
      firstRejection = candidate
    }
  }
  return firstRejection ?? { eligible: false, code: 'model_not_advertised', service: null, reason: 'model not advertised' }
}

export function classifyVerificationTargetServices(
  peer: PeerInfo,
  services: readonly string[],
  policy: VerificationTargetPolicy,
): TargetEligibility {
  return classifyPeerServices(peer, services, (service) => classifyVerificationTarget(peer, service, policy))
}

/**
 * Whether `records` (already filtered through `resumeMaterialFor` for confirmation identity and
 * freshness) retain a billing record that `verifyModelTarget` will keep without dispatching any
 * new billing probes.
 */
export function retainsBillingRecord(records: StoredCheckRecords | undefined): boolean {
  if (!records) return false
  const kept = withoutOrphans(records)
  return kept.billing != null && keepsCarriedBillingRecord(kept.billing)
}

/**
 * Checks whether an exact-service target may continue without running new billing probes
 * (a usable close-call extension or a repair retaining a kept billing record): classifies only
 * `[service]` with `{ ...policy, work }` and returns the match only when it resolves to that
 * exact service (ignoring unrelated canonical aliases).
 */
export function eligibleExtension(
  peer: PeerInfo,
  service: string | null | undefined,
  policy: VerificationTargetPolicy,
  work: Exclude<VerificationTargetWork, 'full'> = 'extension',
): { eligible: true; service: string } | null {
  if (!service) return null
  const match = classifyVerificationTargetServices(peer, [service], { ...policy, work })
  return match.eligible && match.service.toLowerCase() === service.toLowerCase() ? match : null
}

/**
 * Classifies a scheduled target: an eligible exact-service close-call extension or retained-billing
 * repair (neither of which dispatches native billing probes) takes precedence over a full audit.
 * `fullServices` is evaluated only when no eligible no-billing target applies.
 */
export function classifyScheduledTarget(
  peer: PeerInfo,
  chatOnlyService: string | null | undefined,
  fullServices: () => readonly string[],
  policy: VerificationTargetPolicy,
  chatOnlyWork: Exclude<VerificationTargetWork, 'full'> = 'extension',
): TargetEligibility {
  return eligibleExtension(peer, chatOnlyService, policy, chatOnlyWork)
    ?? classifyVerificationTargetServices(peer, fullServices(), { ...policy, work: 'full' })
}

/** One seller of a crowd: the service it is asked for and, when it announces any, the APIs it advertises for it. */
export type AuditableSeller = TokenizerPrecheckSeller & {
  protocols?: string[]
  /** On the billing route, the provider its probes name (`planNativeBillingRoute`). */
  provider?: string
}

function auditableSeller(peer: PeerInfo, service: string, route: 'chat' | 'billing'): AuditableSeller {
  const protocols = preferredBillingProtocols(peer, service)
  const provider = route === 'billing' ? planNativeBillingRoute(peer, service, protocols)?.provider : undefined
  return { peerId: peer.peerId, service, ...(protocols.length > 0 ? { protocols } : {}), ...(provider ? { provider } : {}) }
}

/**
 * The model's sellers this run would ask on one route, the crowd of the tests that ask a model's other sellers: every
 * peer the buyer sees that it would audit for the model under the model's own service names, whether or not this run
 * audits it. So a retry, a confirmation, a `--peer` run, and a run in which most sellers are finished, held or judged by
 * another auditor still have the model's other sellers to hold a wrong reference against. A peer the buyer would refuse
 * on that route (priced above the reference, under the reputation floor, without ResponseAuth) is left out: a request
 * to it could only fail. The `chat` crowd (`MethodEnv.sellers`: the tokenizer pre-check, input overhead and echo)
 * gates on shared seller eligibility plus the planned Chat route price; the `billing` crowd (`MethodEnv.billingSellers`)
 * gates on shared seller eligibility plus the planned native route price only (ignoring unrelated Chat offers). One
 * entry per peer, with the APIs it advertises for the service when it announces any.
 */
export function auditableSellers(
  peers: readonly PeerInfo[],
  services: readonly string[],
  policy: VerificationTargetPolicy,
  route: 'chat' | 'billing' = 'chat',
): AuditableSeller[] {
  const sellers = new Map<string, AuditableSeller>()
  const chatPolicy: VerificationTargetPolicy = { ...policy, billingEnabled: false }
  for (const peer of peers) {
    const key = peerComparisonKey(peer.peerId)
    if (sellers.has(key)) continue
    const eligibility = route === 'billing'
      ? classifyPeerServices(peer, services, (service) => classifyBillingWitness(peer, service, policy))
      : classifyVerificationTargetServices(peer, services, chatPolicy)
    if (!eligibility.eligible) continue
    sellers.set(key, auditableSeller(peer, eligibility.service, route))
  }
  return [...sellers.values()]
}

/**
 * Every eligible offer of the model's sellers on one route before deduplicating by peer: preserves all eligible
 * exact-named and canonical-named offers per peer so checks that enforce replay witness admission (`input-overhead`
 * and `billing`) can choose an in-cap replay-recognized offer even when an operator-configured alias appears earlier
 * in `services`. Deduplicated by `(peer, lowercased service)` while preserving exact-first order.
 */
export function auditableSellerOffers(
  peers: readonly PeerInfo[],
  services: readonly string[],
  policy: VerificationTargetPolicy,
  route: 'chat' | 'billing' = 'chat',
): AuditableSeller[] {
  const names = services
    .map((service) => service.trim().toLowerCase())
    .filter((service, index, all) => service.length > 0 && all.indexOf(service) === index)
  const offers: AuditableSeller[] = []
  const seen = new Set<string>()
  const chatPolicy: VerificationTargetPolicy = { ...policy, billingEnabled: false }
  const classify = (peer: PeerInfo, service: string): TargetEligibility => (
    route === 'billing'
      ? classifyBillingWitness(peer, service, policy)
      : classifyVerificationTarget(peer, service, chatPolicy)
  )
  for (const peer of peers) {
    const peerKey = peerComparisonKey(peer.peerId)
    const advertised = advertisedServices(peer)
    const exact = names.filter((name) => advertised.has(name))
    const rest = names.filter((name) => !advertised.has(name))
    for (const candidate of [...exact, ...rest]) {
      const eligibility = classify(peer, candidate)
      if (!eligibility.eligible) continue
      const offerKey = `${peerKey}\u0000${eligibility.service.trim().toLowerCase()}`
      if (seen.has(offerKey)) continue
      seen.add(offerKey)
      offers.push(auditableSeller(peer, eligibility.service, route))
    }
  }
  return offers
}

type ResolvedOffer =
  | { kind: 'valid'; offer: TokenPricingUsdPerMillion }
  | { kind: 'invalid'; problem: string }
  | null

/** Classifies an advertised price offer: `null` permits fallback, while `invalid` stops fallback. */
function classifyOffer(offer: TokenPricingUsdPerMillion | undefined | null): ResolvedOffer {
  if (!offer) return null
  return isValidOffer(offer) ? { kind: 'valid', offer } : { kind: 'invalid', problem: offerProblem(offer) }
}

/**
 * The seller's price for the model, as the buyer's router reads it: a provider's offer for the
 * service (or that provider's defaults) is final, so an invalid one is refused rather than replaced
 * by a cheaper or valid fallback, which would let the audit pick a seller the buyer never routes to.
 */
function resolveAdvertisedOfferWithProvider(
  peer: PeerInfo,
  normalizedModel: string,
): { offer: ResolvedOffer; provider: string | null } {
  const providers = [
    ...peer.providers,
    ...(peer.metadata?.providers ?? []).map((entry) => entry.provider),
    ...Object.keys(peer.providerPricing ?? {}),
  ].filter((provider, index, all) => provider.trim().length > 0 && all.indexOf(provider) === index)

  for (const provider of providers) {
    const listed = providerOfferFor(peer, provider, normalizedModel)
    if (!listed.listsService) continue
    const classified = classifyOffer(listed.offer)
    if (classified) return { offer: classified, provider }
  }

  return { offer: peerDefaultOffer(peer), provider: null }
}

/**
 * One provider's offer for a service, as the buyer's router reads it: its price for the service, else the provider's
 * defaults. `listsService` says whether the provider names the service in its prices or its announcement.
 */
function providerOfferFor(
  peer: PeerInfo,
  provider: string,
  normalizedModel: string,
): { listsService: boolean; offer: TokenPricingUsdPerMillion | undefined } {
  const matrixEntry = Object.entries(peer.providerPricing ?? {})
    .find(([name]) => name.toLowerCase() === provider.toLowerCase())?.[1]
  const announcement = peer.metadata?.providers?.find(
    (entry) => entry.provider.toLowerCase() === provider.toLowerCase(),
  )
  const matrixService = Object.entries(matrixEntry?.services ?? {})
    .find(([service]) => service.trim().toLowerCase() === normalizedModel)?.[1]
  const announcedService = announcement?.services
    .some((service) => service.trim().toLowerCase() === normalizedModel) ?? false
  const announcementServicePrice = Object.entries(announcement?.servicePricing ?? {})
    .find(([service]) => service.trim().toLowerCase() === normalizedModel)?.[1]
  const matrixProtocols = Object.entries(peer.providerServiceApiProtocols ?? {})
    .find(([name]) => name.toLowerCase() === provider.toLowerCase())?.[1]
  const protocolService = Object.keys(matrixProtocols?.services ?? {})
    .some((service) => service.trim().toLowerCase() === normalizedModel)
  return {
    listsService: !!matrixService || announcedService || !!announcementServicePrice || protocolService,
    offer: matrixService ?? announcementServicePrice ?? matrixEntry?.defaults ?? announcement?.defaultPricing,
  }
}

/** The peer's default price, when it announces a complete one. */
function peerDefaultOffer(peer: PeerInfo): ResolvedOffer {
  if (
    isFiniteNonNegative(peer.defaultInputUsdPerMillion)
    && isFiniteNonNegative(peer.defaultOutputUsdPerMillion)
  ) {
    const offer: TokenPricingUsdPerMillion = {
      inputUsdPerMillion: peer.defaultInputUsdPerMillion,
      outputUsdPerMillion: peer.defaultOutputUsdPerMillion,
      ...(isFiniteNonNegative(peer.defaultCachedInputUsdPerMillion)
        ? { cachedInputUsdPerMillion: peer.defaultCachedInputUsdPerMillion }
        : {}),
    }
    return classifyOffer(offer)
  }

  return null
}

/** What makes an advertised offer invalid for the buyer's router, in a few words. */
function offerProblem(offer: TokenPricingUsdPerMillion): string {
  const cached = offer.cachedInputUsdPerMillion
  if (
    isFiniteNonNegative(offer.inputUsdPerMillion) && isFiniteNonNegative(offer.outputUsdPerMillion)
    && cached !== undefined && isFiniteNonNegative(cached) && cached > offer.inputUsdPerMillion
  ) {
    return `cached input $${cached} per 1M is above input $${offer.inputUsdPerMillion}`
  }
  return 'a price is missing, negative or not a number'
}

function isValidOffer(offer: TokenPricingUsdPerMillion | undefined): offer is TokenPricingUsdPerMillion {
  return !!offer
    && isFiniteNonNegative(offer.inputUsdPerMillion)
    && isFiniteNonNegative(offer.outputUsdPerMillion)
    && (offer.cachedInputUsdPerMillion === undefined || isFiniteNonNegative(offer.cachedInputUsdPerMillion))
    // The buyer's router refuses an offer whose cached input costs more than input, so it is not audited either.
    && (offer.cachedInputUsdPerMillion === undefined || offer.cachedInputUsdPerMillion <= offer.inputUsdPerMillion)
}

/** Every name the audited model currently goes by (empty for a model that is not audited). */
function currentServiceNames(model: string): string[] {
  return auditedServiceNames(model)
}

/**
 * The APIs a seller advertises for a service, as a test that asks it in its own API chooses from them: those of its
 * healthy offers when one of them speaks an API the billing check probes natively, so a failing offer of the same model
 * never displaces a healthy one; otherwise every offer's, failing ones included, since a failing offer is better than none.
 * An API the billing check cannot reach untranslated (`planNativeRoute`) is left out, so it probes one it can.
 */
function preferredBillingProtocols(peer: PeerInfo, service: string): string[] {
  const native: readonly string[] = BILLING_NATIVE_PROTOCOLS
  const healthy = findAdvertisedServiceProtocols([peer], service, false)
  const advertised = healthy.some((protocol) => native.includes(protocol))
    ? healthy
    : findAdvertisedServiceProtocols([peer], service, true)
  return advertised.filter((protocol) => !native.includes(protocol)
    || planNativeRoute(peer, protocol as ServiceApiProtocol, service) !== null)
}

/** Own-property lookup on an optional record, never reading prototype keys. */
function ownValue<T>(record: Record<string, T> | undefined, key: string): T | undefined {
  return record && Object.hasOwn(record, key) ? record[key] : undefined
}

/**
 * Whether `provider` (exact key) offers `serviceId` (exact key) as buyer-core's `providerOffersService` checks it.
 * Metadata announcements are read only when none of the buyer lookup matrices are present (minimal fixtures).
 */
function providerOffersExactService(peer: PeerInfo, provider: string, serviceId: string): boolean {
  if (ownValue(ownValue(peer.providerPricing, provider)?.services, serviceId) !== undefined) return true
  if (ownValue(ownValue(peer.providerServiceUnitBillingModels, provider)?.services, serviceId) !== undefined) return true
  if (ownValue(ownValue(peer.providerServiceApiProtocols, provider)?.services, serviceId) !== undefined) return true
  if (ownValue(ownValue(peer.providerServiceCategories, provider)?.services, serviceId) !== undefined) return true
  if (peer.providerPricing || peer.providerServiceUnitBillingModels || peer.providerServiceApiProtocols || peer.providerServiceCategories) {
    return false
  }
  const announcement = (peer.metadata?.providers ?? []).find((entry) => entry.provider === provider)
  return Boolean(announcement?.services.includes(serviceId) || ownValue(announcement?.servicePricing, serviceId) !== undefined)
}

/**
 * The buyer's peer-level default price, derived via buyer-core's shared advertised-pricing helper
 * (`advertisedPeerDefaultPricing`) and validated as an offer.
 */
function buyerPeerDefaultOffer(peer: PeerInfo): ResolvedOffer {
  return classifyOffer(advertisedPeerDefaultPricing(peer))
}

/**
 * The buyer's session-map price for `serviceId` when `selectBillingRoute` has no route or leaves `tokenPricing` unset:
 * derived via buyer-core's shared `resolveAdvertisedSessionPricing` (last-provider-wins `providerPricing`, else peer
 * defaults) and validated as an offer.
 */
function resolveSessionMapOffer(peer: PeerInfo, serviceId: string): ResolvedOffer {
  return classifyOffer(resolveAdvertisedSessionPricing(peer, serviceId))
}

/**
 * Applies the four-tier offer fallback order (matrix service price, announcement service price,
 * matrix defaults, announcement defaults) and classifies the first defined price. An invalid
 * price returns `{ kind: 'invalid' }` rather than falling through.
 */
function offerFromSources(
  matrixEntry: NonNullable<PeerInfo['providerPricing']>[string] | undefined,
  announcement: NonNullable<PeerInfo['metadata']>['providers'][number] | undefined,
  serviceId: string,
): ResolvedOffer {
  const matrixService = ownValue(matrixEntry?.services, serviceId)
  const announcementServicePrice = ownValue(announcement?.servicePricing, serviceId)
  return classifyOffer(matrixService ?? announcementServicePrice ?? matrixEntry?.defaults ?? announcement?.defaultPricing)
}

/**
 * Mirrors buyer-core's free-by-price check (`isRequestFreeByPrice`) on the planned request's
 * wire path, provider header, and routed service before falling back to session-map pricing.
 */
function isPlannedRequestFreeByPrice(
  peer: PeerInfo,
  provider: string,
  serviceId: string,
  path: string,
): boolean {
  const plannedRequest: SerializedHttpRequest = {
    requestId: 'verifier-price-gate',
    method: 'POST',
    path,
    headers: {
      'content-type': 'application/json',
      'x-antseed-provider': provider,
      'x-antseed-service': serviceId,
    },
    body: new TextEncoder().encode(JSON.stringify({ model: serviceId })),
  }
  return isRequestFreeByPrice(peer, plannedRequest)
}

const FREE_OFFER: ResolvedOffer = { kind: 'valid', offer: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } }

/**
 * The exact offer the buyer prices a routed request at for `(provider, serviceId)`. The route planner
 * lowercases `provider`, so it is resolved as buyer-core's `selectProviderForService` selects it: to the first name in
 * `peer.providers` that matches in any case. When that provider offers `serviceId` (in pricing, unit billing, APIs or
 * categories), the price is its exact per-service price, else its defaults, else the peer's default price (checking
 * buyer-core's free-by-price gate before falling back to the buyer's session pricing map when unset). When that
 * provider does not offer `serviceId` (for instance, case-twin providers where the first twin omits the service),
 * buyer-core has no route price and first checks `isRequestFreeByPrice` before falling back to the session pricing map
 * (`resolveSessionMapOffer`), so the same price is held to the cap. An invalid offer is refused, never replaced.
 */
function resolveProviderOffer(peer: PeerInfo, provider: string, serviceId: string, path: string): ResolvedOffer {
  const pricing = peer.providerPricing ?? {}
  const named = peer.providers.find((candidate) => candidate.toLowerCase() === provider.toLowerCase())
  if (named !== undefined) {
    if (!providerOffersExactService(peer, named, serviceId)) {
      if (isPlannedRequestFreeByPrice(peer, provider, serviceId, path)) return FREE_OFFER
      return resolveSessionMapOffer(peer, serviceId)
    }
    const matrixEntry = ownValue(pricing, named)
    const announcement = peer.providerPricing
      ? undefined
      : (peer.metadata?.providers ?? []).find((entry) => entry.provider === named)
    const direct = offerFromSources(matrixEntry, announcement, serviceId)
      ?? buyerPeerDefaultOffer(peer)
    if (direct) return direct
    if (isPlannedRequestFreeByPrice(peer, provider, serviceId, path)) return FREE_OFFER
    return resolveSessionMapOffer(peer, serviceId)
  }
  const matrixEntry = ownValue(pricing, provider)
    ?? Object.entries(pricing).find(([name]) => name.toLowerCase() === provider.toLowerCase())?.[1]
  const announcements = peer.metadata?.providers ?? []
  const announcement = announcements.find((entry) => entry.provider === provider)
    ?? announcements.find((entry) => entry.provider.toLowerCase() === provider.toLowerCase())
  const matrixService = ownValue(matrixEntry?.services, serviceId)
  const announcedService = announcement?.services.includes(serviceId) ?? false
  const announcementServicePrice = ownValue(announcement?.servicePricing, serviceId)
  if (!matrixService && !announcedService && !announcementServicePrice) return null
  return offerFromSources(matrixEntry, announcement, serviceId) ?? buyerPeerDefaultOffer(peer)
}

/**
 * The route and offer a pinned Chat Completions request is dispatched to: resolved via the same route
 * planner the buyer proxy uses (`resolvePeerRoutePlan` with `serviceFilterMode: 'lenient'`),
 * falling back to `resolveAdvertisedOfferWithProvider` only when no protocol-level plan can be built
 * (for example, protocol-less legacy peer records).
 */
function resolvePlannedChatRoute(
  peer: PeerInfo,
  service: string,
  matchedService: string,
): { offer: ResolvedOffer; provider: string | null; normalizedService: string } {
  const plan = resolvePeerRoutePlan(peer, 'openai-chat-completions', service, null, { serviceFilterMode: 'lenient' })
  if (plan) {
    const targetProtocol = plan.selection?.targetProtocol
    const path = targetProtocol === 'anthropic-messages'
      ? '/v1/messages'
      : targetProtocol === 'openai-responses'
        ? '/v1/responses'
        : '/v1/chat/completions'
    return {
      offer: resolveProviderOffer(peer, plan.provider, plan.serviceId ?? service, path),
      provider: plan.provider,
      normalizedService: (plan.serviceId ?? matchedService).trim().toLowerCase(),
    }
  }
  const fallback = resolveAdvertisedOfferWithProvider(peer, matchedService)
  return { offer: fallback.offer, provider: fallback.provider, normalizedService: matchedService }
}

function resolvePlannedChatOffer(peer: PeerInfo, service: string, matchedService: string): ResolvedOffer {
  return resolvePlannedChatRoute(peer, service, matchedService).offer
}

/**
 * The route of a pinned billing probe that names its provider: the seller's best provider that speaks the probe's API
 * natively. Each provider is planned alone, as the buyer proxy plans a request naming it, and one the proxy would
 * translate for is left out. Of the rest a healthy offer goes before a failing one, then the proxy's own price order
 * decides (the cheapest valid price, else the first). Null when the probe cannot reach the seller untranslated.
 */
function planNativeRoute(
  peer: PeerInfo,
  protocol: ServiceApiProtocol,
  service: string,
  usable: (plan: PeerProtocolRoutePlan) => boolean = () => true,
): PeerProtocolRoutePlan | null {
  const providers = [...new Set(peer.providers.map((provider) => provider.trim().toLowerCase()).filter(Boolean))]
  const plans = providers.flatMap((provider) => {
    const plan = resolvePeerRoutePlan(peer, protocol, service, provider, { serviceFilterMode: 'lenient' })
    return plan && !plan.selection?.requiresTransform && usable(plan) ? [plan] : []
  })
  const listed = plans.flatMap((plan) => {
    const offer = plan.serviceId ? findExactAdvertisedServiceOffer(peer, plan.provider, plan.serviceId, true) : null
    return offer ? [{ plan, offer }] : []
  })
  if (listed.length > 0) {
    const healthy = listed.filter(({ offer }) => !isServiceHealthFailing(offer.health))
    const pool = healthy.length > 0 ? healthy : listed
    const best = selectLowestPricedNetworkServiceOffer(pool.map(({ offer }) => offer))
    return pool.find(({ offer }) => offer === best)?.plan ?? null
  }
  // A plan without a listed service only guesses from the provider's APIs: never for a service another provider lists.
  return providers.some((provider) => findAdvertisedServiceOffer(peer, provider, service, true) !== null) ? null : plans[0] ?? null
}

/**
 * The seller's provider for each text API it speaks natively, for a test that must reach the seller untranslated. An
 * offer priced above the audit's cap, or whose price is invalid, is left out.
 */
export function nativeProvidersOf(peer: PeerInfo, service: string, cap?: AuditPriceCap): Record<string, string> {
  const paths = { 'anthropic-messages': '/v1/messages', 'openai-responses': '/v1/responses', 'openai-chat-completions': '/v1/chat/completions' } as const
  return Object.fromEntries(Object.entries(paths).flatMap(([protocol, path]) => {
    // A worker-encrypted answer is signed sealed, so no test can read it.
    const plan = planNativeRoute(peer, protocol as ServiceApiProtocol, service, (candidate) => {
      if (routeUsesWorkerE2E(peer, candidate.provider, (candidate.serviceId ?? service).trim().toLowerCase())) return false
      if (!cap) return true
      const offer = candidate.serviceId ? resolveProviderOffer(peer, candidate.provider, candidate.serviceId, path) : null
      return offer?.kind === 'valid' && !auditPriceRejection(offer.offer, cap)
    })
    return plan ? [[protocol, plan.provider]] : []
  }))
}

/** The native route of the billing check's probes, in the API the check chooses from `protocols`. */
function planNativeBillingRoute(
  peer: PeerInfo,
  service: string,
  protocols: readonly string[] = preferredBillingProtocols(peer, service),
): PeerProtocolRoutePlan | null {
  const variant = chooseBillingVariant({ protocols, model: service })
  const protocol = detectRequestServiceApiProtocol({ path: billingPathOf(variant), headers: {} })
  return protocol === null ? null : planNativeRoute(peer, protocol, service)
}

/**
 * The route and offer the billing check's probes are dispatched to: the provider they name and the service the buyer
 * proxy plans there, in the API the check chooses for the seller, read from the path the probes are sent
 * on, together with that route's exact provider offer (null when no native route for an advertised service is planned).
 * `protocols` are the APIs the seller advertises for the service, when already read.
 */
function resolveNativeBillingOffer(
  peer: PeerInfo,
  service: string,
  protocols: readonly string[] = preferredBillingProtocols(peer, service),
): {
  plan: ReturnType<typeof planNativeBillingRoute>
  offer: ResolvedOffer
} {
  const variant = chooseBillingVariant({ protocols, model: service })
  const plan = planNativeBillingRoute(peer, service, protocols)
  const offer = plan?.serviceId ? resolveProviderOffer(peer, plan.provider, plan.serviceId, billingPathOf(variant)) : null
  return { plan, offer }
}

/**
 * The APIs a seller advertises for a service (`preferredBillingProtocols`) and the valid advertised prices of the offer
 * its native billing probes are dispatched to, with the provider they name, as a test that probes the seller in its own
 * API reads them (`SellerAuditStart.seller`). The APIs are left out when the seller announces none, and the prices when
 * that offer's are invalid, rather than read from another provider. `provider` is null when no provider speaks the
 * probes' API natively.
 */
export function sellerOfferTerms(
  peer: PeerInfo,
  service: string,
): { protocols?: string[]; pricing?: TokenPricingUsdPerMillion; provider: string | null } {
  const protocols = preferredBillingProtocols(peer, service)
  const native = resolveNativeBillingOffer(peer, service, protocols)
  const offer = native.offer
    ?? resolvePlannedChatOffer(peer, service, service.trim().toLowerCase())
  return {
    ...(protocols.length > 0 ? { protocols } : {}),
    ...(offer?.kind === 'valid' ? { pricing: { ...offer.offer } } : {}),
    provider: native.plan?.provider ?? null,
  }
}

function isFiniteNonNegative(value: number | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

export async function verifyModelTarget(input: ModelTargetInput): Promise<ModelVerificationTargetResult | ModelVerificationSkip> {
  return withAuditReader(input.context.responseAuthReader, (responseAuthReader) => (
    auditModelTarget({ ...input, context: { ...input.context, responseAuthReader } })
  ))
}

interface ModelTargetInput {
  context: ProxyVerificationContext
  target: PeerInfo
  service: string
  reference: KbfReferenceV1
  auditId?: string
  resume?: ModelVerificationResumeInput
  checkpointIdentity?: {
    runId: string
    epoch: string
    model: string
  }
  extension?: boolean
  /**
   * Settled test records of an earlier attempt that this fresh audit carries without resuming its questions (a retry
   * after a close call's extra set, or after its question set was retired): they are not asked again.
   */
  carried?: StoredCheckRecords
  /**
   * The audit answers another auditor's waiting DIFF, flagged by these checks (`same-check.ts`): a flag by any
   * other check does not end it, so the checks that must confirm always run to their end.
   */
  confirming?: ConfirmationIdentity
  /**
   * This is the auditor's last attempt at the seller: a FLIPS reference that is not whole does not stop the audit, which
   * runs with FLIPS at no result (`flipsReferenceDecision`), so the tests that decided stand.
   */
  lastAuditorAttempt?: boolean
}

async function auditModelTarget(input: ModelTargetInput): Promise<ModelVerificationTargetResult | ModelVerificationSkip> {
  const confirmingIdentity = input.confirming
    ? { checks: [...input.confirming.checks], ...(input.confirming.reportedAt !== undefined ? { reportedAt: input.confirming.reportedAt } : {}) }
    : null
  const confirmingEvidence = confirmingIdentity ? { confirming: confirmingIdentity } : {}
  const batches = kbfAuditBatches(input.reference.probes)
  const deadline = new LazyAuditDeadline(
    input.context.auditTimeoutMs,
    Math.max(input.context.auditTimeoutMs, input.context.auditMaxTimeoutMs ?? DEFAULT_AUDIT_MAX_TIMEOUT_MS),
  )
  // Without receipts nothing the seller answers counts, and without free deposit it is not asked: the audit ends at once,
  // and not on the seller's account.
  const buyerFailed = input.context.responseAuthReader.failed
  buyerFailed?.throwIfAborted()
  const stopForBuyer = () => deadline.controller.abort()
  buyerFailed?.addEventListener('abort', stopForBuyer, { once: true })
  const auditId = input.auditId ?? canonicalHashBytes32({
    domain: 'antseed-verifier-provisional-audit-v1',
    peerId: input.target.peerId,
    referenceId: input.reference.referenceId,
    startedAt: Date.now(),
  })
  const exchangeByBatch = new Map<number, ProxyAuditEvidenceExchangeV1>()
  for (const exchange of input.resume?.exchanges ?? []) {
    const expectedProbeIds = batches[exchange.batchIndex]?.probes.map((probe) => probe.id)
    if (isReusableExchange(exchange) && expectedProbeIds && sameStrings(exchange.probeIds, expectedProbeIds)) {
      // Re-score with the current rule so a checkpoint written before unscoreable
      // answers were left out does not count them as wrong.
      exchangeByBatch.set(exchange.batchIndex, {
        ...exchange,
        matches: computeMatchVector(exchange.answers, batches[exchange.batchIndex]!.probes),
      })
    }
  }
  const reusedBatchIndexes = [...exchangeByBatch.keys()].sort((left, right) => left - right)
  const pending = batches.flatMap((batch, batchIndex) => exchangeByBatch.has(batchIndex)
    ? []
    : [{ probes: batch.probes, batchIndex }])
  const sampling: AuditSamplingState = {
    omit: input.resume?.exchanges.some((exchange) => exchange.omittedSamplingFields?.length) ?? false,
    omitThinking: input.resume?.exchanges.some((exchange) => exchange.omittedThinkingSuppression === true) ?? false,
  }
  const target = {
    peerId: input.target.peerId,
    displayName: input.target.displayName ?? null,
    agentId: input.target.onChainAgentId ? String(input.target.onChainAgentId) : null,
    service: input.service,
  }
  const evidenceHead = (createdAt: number) => ({
    version: 1 as const,
    kind: 'antseed-buyer-proxy-kbf-audit' as const,
    evidenceLevel: 'proxy-observation-with-verified-response-auth-no-payment-evidence' as const,
    createdAt: new Date(createdAt).toISOString(),
    buyerProxy: {
      baseUrl: input.context.proxy.baseUrl,
      statePath: basename(input.context.proxy.statePath),
      pid: input.context.proxy.pid,
    },
    target,
    reference: {
      referenceId: input.reference.referenceId,
      referenceModel: input.reference.referenceModel,
      queryProfileHash: queryProfileHash(input.reference.queryProfile),
      queryProfile: input.reference.queryProfile,
      statisticalPower: input.reference.statisticalPower,
      statisticalPowerEvidence: input.reference.statisticalPowerEvidence as unknown as Record<string, unknown>,
      selfTest: input.reference.selfTest,
      ...(input.reference.calibration ? { calibration: input.reference.calibration } : {}),
      probes: input.reference.probes,
    },
  })
  const resumeEvidence = input.resume ? {
    resume: {
      parentAuditId: input.resume.parentAuditId,
      reservationAuditId: input.resume.reservationAuditId,
      parentEvidenceHash: input.resume.parentEvidenceHash,
      reusedBatchIndexes,
    },
  } : {}
  // Every test of the audit runs, and none ends it (rule `all-tests-v1`, `audit-checks.ts` `verdictOf`): the
  // pre-check, thinking discovery, the questions, then the cap check and the echo check. The questions come before
  // the other output tests, so they keep their time and are not announced by requests a seller could recognise; a
  // test that runs out of time has no result, which blocks nothing. An extra set of a close call asks questions only.
  // Each test runs once in an audit's chain of attempts: a resume or a retry carries what an earlier attempt found
  // (`resume.records`) and does not ask it again.
  const runsTests = !input.extension
  // A carried test judged against an earlier test that is asked now is asked again with it (`withoutOrphans`).
  const carried: StoredCheckRecords = withoutOrphans(input.resume?.records ?? input.carried ?? {})
  const sellerTarget = {
    peerId: input.target.peerId,
    service: input.service,
    serviceAliases: [...input.reference.serviceAliases, ...currentServiceNames(input.reference.referenceModel)],
    // What the billing check probes natively and prices its calls at, when the seller announces them.
    ...sellerOfferTerms(input.target, input.service),
    nativeProviders: nativeProvidersOf(input.target, input.service, input.context.priceCap),
  }
  const auditStart: SellerAuditStart = {
    seller: sellerTarget,
    bank: input.reference,
    confirming: input.confirming?.checks ?? [],
    lastAuditorAttempt: input.lastAuditorAttempt === true,
  }
  /** The audit's test records by slot: those it carries and keeps, then those it finds. */
  const found: { [Slot in CheckSlot]?: CheckRecords[Slot] } = {}
  /** Keeps a record a test gave, when it has the test's shape. One the buyer cut short is not kept, or a retry would carry it. */
  const keep = (check: RecordCheck<CheckSlot>, record: CheckRecords[CheckSlot] | null): boolean => {
    buyerFailed?.throwIfAborted()
    // Only a record every required write can hold: an unwritable diagnostic is dropped, never a failed audit.
    if (!record || (check.wellFormed && !check.wellFormed(record))) return false
    ;(found as Record<string, unknown>)[check.slot] = record
    return true
  }
  /** Each test in run order (`METHODS`), with its screen when the seller is still to be asked it in this attempt. */
  const tests = recordsOf(carried).map(({ check, record }): { check: RecordCheck<CheckSlot>; asking: MethodScreen<CheckSlot> | null } => {
    const own = runsTests ? input.context[check.slot] : undefined
    const screen = own == null ? null : check.screen(own)
    // A carried record stands unless the test's screen says it is asked again (`keeps`); one that is not this audit's
    // is not kept either way (`carriedIsOfAudit`).
    if (screen && (record == null || !(screen.keeps?.(record, auditStart) ?? true))) return { check, asking: screen }
    if (record != null && (check.carriedIsOfAudit?.(record, auditStart) ?? true)) (found as Record<string, unknown>)[check.slot] = record
    return { check, asking: null }
  })
  // Each test still to be asked has its say before the seller is asked anything paid (`MethodScreen.admit`): an audit a
  // test does not start is the auditor's attempt.
  for (const { check, asking } of tests) {
    if (!asking?.admit) continue
    const answer = asking.admit.decide(auditStart)
    if ((typeof answer === 'string' ? answer : await answer) === 'not-started') throw new AuditNotStarted(check.slot, asking.admit.notStarted)
  }
  // The seller's clock runs only while one of its requests is out: references and crowds are the auditor's time.
  const clock = () => ({
    signal: deadline.controller.signal,
    start: () => deadline.start(),
    finish: (answered: boolean) => deadline.finish(answered),
    offClock: <T>(fn: () => Promise<T>): Promise<T> => deadline.offClock(fn),
    idleMs: deadline.idleMs,
  })
  /** The tests finished so far, as the checkpoint and the evidence store them. */
  const records = (): StoredCheckRecords => inRunOrder(found)
  /** The tests this attempt ran itself: a carried record was paid for by the attempt that ran it. */
  const freshRecords = (): StoredCheckRecords => inRunOrder(found, (slot) => found[slot] !== carried[slot])
  /**
   * What a test is told when it asks the seller: the settings its declaration gives (`resolveThinking`), with the
   * seller's own discovery once it has run.
   */
  const sellerAudit = (check: RecordCheck<CheckSlot>, discovered: SellerThinkingDiscoveryV1 | null): SellerAudit => ({
    ...auditStart,
    thinking: resolveThinking(check.thinking, { model: input.reference.referenceModel, bank: input.reference, discovery: discovered }),
    earlier: records(),
    clock: clock(),
    spare: () => deadline.spare(input.context.auditTimeoutMs),
  })
  // The live audit, from the tests' references to the last test: the deadline's timers end with it, on every way out.
  const live = await (async () => {
    // The references of the tests after the questions are asked together, before the seller is asked anything.
    if (runsTests) {
      await Promise.all(tests.map(({ check, asking }) => (check.phase === 'after-questions' ? asking?.ready?.(auditStart) : undefined)))
    }
    // A test before the questions waits for its own reference first: the wait is the auditor's, not the seller's, so it
    // is off the audit's total time, which an earlier test's requests may have started.
    for (const { check, asking } of tests) {
      if (check.phase !== 'before-questions' || !asking) continue
      const ready = asking.ready
      if (ready) await deadline.offClock(async () => ready(auditStart))
      keep(check, await asking.check(sellerAudit(check, null)))
    }
    // Discovery runs whenever the seller is still to be asked something whose declaration needs its own setting: a
    // question batch (the questions' declaration, `QUESTIONS_CHECK`), or a test a retry asks again after every batch was
    // answered. One list says it for every test (`THINKING_DECLARATIONS`).
    const stillToAsk = [...(pending.length > 0 ? [QUESTIONS_CHECK.thinking] : []), ...tests.flatMap(({ check, asking }) => (asking !== null ? [check.thinking] : []))]
    const discovery = stillToAsk.some(needsSellerDiscovery) && input.context.sellerThinking
      ? await sellerThinkingFor(input.context, input.target, input.service, input.reference, sampling)
      : null
    const settings = sellerRequestSettings(input.context, input.reference, discovery?.record ?? null)
    const sellerThinkingEvidence = discovery
      ? { sellerThinking: discovery.fresh ? discovery.record : { ...discovery.record, reused: true as const } }
      : {}
    const discoveryCost = discovery?.fresh ? summarizeDiscoveryCosts(discovery.record.attempts) : null
    let checkpointTail = Promise.resolve()
    let checkpointFailure: Error | null = null
    /** `bestEffort`: a write made only for a diagnostic (FLIPS) never stops the audit when it fails. */
    const persistCheckpoint = async (options: { bestEffort?: boolean } = {}): Promise<void> => {
      const snapshot = [...exchangeByBatch.values()].sort((left, right) => left.batchIndex - right.batchIndex)
      const checkpoint: ModelAuditCheckpointV1 = {
        version: 2,
        kind: 'antseed-verifier-audit-checkpoint',
        auditId,
        parentAuditId: input.resume?.parentAuditId ?? null,
        reservationAuditId: input.resume?.reservationAuditId ?? auditId,
        ...(input.extension ? { extension: true as const } : {}),
        ...(confirmingIdentity ? { confirming: confirmingIdentity } : {}),
        runId: input.checkpointIdentity?.runId ?? '',
        epoch: input.checkpointIdentity?.epoch ?? '',
        model: input.checkpointIdentity?.model ?? input.reference.referenceModel,
        targetPeerId: input.target.peerId,
        service: input.service,
        referenceId: input.reference.referenceId,
        queryProfileHash: queryProfileHash(input.reference.queryProfile),
        probeIds: input.reference.probes.map((probe) => probe.id),
        exchanges: snapshot,
        records: records(),
        updatedAt: new Date().toISOString(),
      }
      const path = join(input.context.checkpointRootDir ?? input.context.evidenceDir, '.checkpoints', `${auditId}.json`)
      checkpointTail = checkpointTail.then(async () => {
        for (let attempt = 0; attempt < 2; attempt += 1) {
          try {
            await (input.context.writeCheckpoint ?? writeJsonAtomic)(path, checkpoint)
            return
          } catch (error) {
            if (attempt === 1 && options.bestEffort) return
            if (attempt === 1) {
              checkpointFailure = new Error(`audit stopped: checkpoint could not be persisted at ${path}; resume from the last durable checkpoint`, { cause: error })
              deadline.controller.abort()
              throw checkpointFailure
            }
          }
        }
      })
      await checkpointTail
    }
    /** The seller was skipped while its questions were asked (it refused them, its key is gone, ...). */
    let skip: VerificationSkipSignal | null = null
    /** The questions ended in a seller failure (its first batch failed): no other test is started in this attempt. */
    let sellerFailed = false
    /** The first batch failed because the audit's own time ran out, not because of the seller. */
    let firstBatchDeadline = false
    try {
      // A test finished before the questions is kept, so an interrupted audit does not ask it again.
      if (tests.some(({ check, asking }) => check.phase === 'before-questions' && asking !== null && found[check.slot] != null)) await persistCheckpoint()
      const executed = await mapWithAdaptiveConcurrency(
        pending,
        input.context.batchConcurrency,
        async ({ probes, batchIndex }, _pendingIndex, control) => input.context.batchLimiter.run(async () => {
          if (checkpointFailure) throw checkpointFailure
          let answered = false
          let exchange: ProxyAuditEvidenceExchangeV1
          try {
            exchange = await executeProxyProbeBatch(
            { ...input.context, signal: deadline.start(), describeDeadline: () => deadline.describe() },
            input.target,
            input.service,
            input.reference,
            probes,
            batchIndex,
            settings,
            control.reduceToOne,
            sampling,
            )
            answered = exchange.status === 'succeeded'
          } finally {
            deadline.finish(answered)
          }
          exchangeByBatch.set(batchIndex, exchange)
          await persistCheckpoint()
          if (batchIndex === 0 && exchange.status === 'failed' && exchange.outcomeReason?.retryable) {
            throw new VerificationTerminalTransientSignal(exchange)
          }
          return exchange
        }),
        (exchange) => exchange.status === 'succeeded'
          && exchange.responseAuth.status === 'verified'
          && exchange.timing.responseLatencyMs <= input.context.batchConcurrencyPromotionLatencyMs,
      )
      for (const exchange of executed) exchangeByBatch.set(exchange.batchIndex, exchange)
    } catch (error) {
      if (error instanceof VerificationTerminalTransientSignal) {
        sellerFailed = true
        firstBatchDeadline = error.exchange.outcomeReason?.code === 'deadline_exceeded' && deadline.controller.signal.aborted
        exchangeByBatch.set(error.exchange.batchIndex, error.exchange)
        for (const { probes, batchIndex } of pending) {
          if (!exchangeByBatch.has(batchIndex)) {
            exchangeByBatch.set(batchIndex, notAttemptedExchange(
              input.context,
              input.target,
              input.service,
              probes,
              batchIndex,
              settings,
              error.exchange.outcomeReason!,
            ))
          }
        }
        await persistCheckpoint()
      } else if (error instanceof VerificationSkipSignal) {
        skip = error
      } else {
        throw error
      }
    }
    // The other output tests, after the questions, unless the seller was skipped (a flag stands through a skip: the
    // audit is a DIFF with its questions unfinished, and nothing more is asked of the seller), or the questions ended in
    // a seller failure. Once the time limit is reached, a test started then could only find nothing, and a retry asks
    // it again: it is left out, unless it records being stopped (`recordWhenStopped`), so its evidence says why it has
    // no result. A first batch cut off by the audit's own time limit is that same stop, not a seller failure: only the
    // tests that record being stopped run then.
    if (runsTests && !skip && (!sellerFailed || firstBatchDeadline)) {
      // The time is checked before each test.
      const timeLeft = (): boolean => !deadline.controller.signal.aborted
      for (const { check, asking } of tests) {
        if (check.phase !== 'after-questions' || !asking) continue
        if ((firstBatchDeadline || !timeLeft()) && !asking.recordWhenStopped) continue
        if (keep(check, await asking.check(sellerAudit(check, discovery?.record ?? null)))) await persistCheckpoint(asking.bestEffortCheckpoint ? { bestEffort: true } : {})
      }
    }
    return { sellerThinkingEvidence, discoveryCost, skip }
  })().finally(() => {
    deadline.close()
    buyerFailed?.removeEventListener('abort', stopForBuyer)
  })
  buyerFailed?.throwIfAborted()
  const { sellerThinkingEvidence, discoveryCost, skip } = live
  const flaggedSoFar = (): boolean => readingsOfEvidence({ ...records(), exchanges: [] }, null).some((reading) => reading.outcome === 'flag')
  // A skip with no flag is today's skip: the seller is not audited this run, and what ran before is paid for.
  if (skip && !flaggedSoFar()) return writeSkip(skip)

  /** The skip evidence, with what ran before the seller was skipped (hoisted: used above). */
  async function writeSkip(error: VerificationSkipSignal): Promise<ModelVerificationSkip> {
    const completedAt = Date.now()
    const ran = records()
    // Only what this attempt asked is its cost: a carried test was paid for by the attempt that ran it.
    const ranCosts = testCosts(freshRecords())
    const evidence: ProxyAuditSkipEvidenceV1 = {
      version: 1,
      kind: 'antseed-buyer-proxy-target-skip',
      evidenceLevel: 'proxy-observation-no-payment-evidence',
      createdAt: new Date(completedAt).toISOString(),
      buyerProxy: {
        baseUrl: input.context.proxy.baseUrl,
        statePath: basename(input.context.proxy.statePath),
        pid: input.context.proxy.pid,
      },
      target: {
        peerId: input.target.peerId,
        displayName: input.target.displayName ?? null,
        agentId: input.target.onChainAgentId ? String(input.target.onChainAgentId) : null,
        service: input.service,
      },
      reference: {
        referenceId: input.reference.referenceId,
        referenceModel: input.reference.referenceModel,
      },
      ...sellerThinkingEvidence,
      ...ran,
      exchange: error.exchange,
      result: {
        status: 'SKIPPED',
        code: error.code,
        reason: error.reason,
        outcomeReason: withBatchCounts(error.outcomeReason, 1, batches.length),
        // The tests that ran before the seller was skipped were paid for.
        ...(ranCosts.length > 0 ? { cost: addAuditCostSummaries(...ranCosts) } : {}),
      },
    }
    const evidenceHash = canonicalHashBytes32(evidence)
    const resolvedAuditId = input.auditId ?? deriveProxyAuditId({
      targetPeerId: input.target.peerId,
      referenceId: input.reference.referenceId,
      completedAt,
      evidenceHash,
    })
    const written = await writeProxyAuditSkipEvidence(input.context.evidenceDir, resolvedAuditId, evidence)
    return {
      peerId: input.target.peerId,
      displayName: input.target.displayName ?? null,
      agentId: input.target.onChainAgentId ? String(input.target.onChainAgentId) : null,
      service: input.service,
      status: 'SKIPPED',
      code: error.code,
      reason: error.reason,
      outcomeReason: withBatchCounts(error.outcomeReason, 1, batches.length),
      source: 'runtime',
      auditId: resolvedAuditId,
      evidencePath: written.path,
      evidenceHash: written.evidenceHash,
      ...(ranCosts.length > 0 ? { requestCount: testRequestCount(freshRecords()), cost: addAuditCostSummaries(...ranCosts) } : {}),
      ...(confirmingIdentity ? { confirming: [...confirmingIdentity.checks], ...(confirmingIdentity.reportedAt !== undefined ? { confirmingReportedAt: confirmingIdentity.reportedAt } : {}) } : {}),
    }
  }

  if (skip) exchangeByBatch.set(skip.exchange.batchIndex, skip.exchange)
  const exchanges = [...exchangeByBatch.values()].sort((left, right) => left.batchIndex - right.batchIndex)
  const answersByProbeId = new Map<string, number | null>()
  const matchesByProbeId = new Map<string, 0 | 1 | null>()
  for (const exchange of exchanges) {
    for (const [index, probeId] of exchange.probeIds.entries()) {
      answersByProbeId.set(probeId, exchange.answers[index] ?? null)
      matchesByProbeId.set(probeId, exchange.matches[index] ?? null)
    }
  }
  const answers = input.reference.probes.map((probe) => answersByProbeId.get(probe.id) ?? null)
  const matchVector = input.reference.probes.map((probe) => matchesByProbeId.get(probe.id) ?? null)
  // New looks are decided by the current coverage rule, named in the evidence so every reader judges them by it.
  const fragment = verifyKbf(input.reference, { answers, matchVector }, { ...KBF_AUDIT_VERIFY_OPTIONS, coverageRule: KBF_COVERAGE_RULE })
  if (fragment.verdict === 'UNKNOWN') throw new Error(fragment.verdictReason ?? 'verification returned UNKNOWN')

  const completedAt = Date.now()
  const authenticated = exchanges.every((exchange) => exchange.status !== 'succeeded'
    || exchange.responseAuth.status === 'verified')
  // The questions' own verdict, exactly as the questions decide alone; a skip leaves them unfinished.
  const questionsVerdict = skip ? 'UNDETERMINED' as const : authenticated ? fragment.verdict : 'UNDETERMINED' as const
  const questionsReason = skip
    ? `the questions were not finished: the seller was skipped (${skip.reason})`
    : authenticated ? fragment.verdictReason : 'one or more successful proxy batches lacked valid verified ResponseAuth'
  const questionsOutcome = skip
    ? withBatchCounts(skip.outcomeReason, 1, batches.length)
    : questionsVerdict === 'UNDETERMINED' ? summarizeUndeterminedReason(exchanges, batches.length) : null
  const ran = records()
  // The tests the run had none of for the model (`noRecord`): they are not active, so they never block a SAME.
  const noRecord = runsTests ? await noRecordEntries({
    records: ran,
    screened: (slot) => input.context[slot] != null,
    read: input.context.runFile ?? ((name) => readJsonIfExists<unknown>(join(input.context.checkpointRootDir ?? input.context.evidenceDir, name)).catch(() => null)),
    confirming: auditStart.confirming,
  }) : []
  // Tests and discovery are paid for like batches. This attempt's cost counts what it sent itself: a carried test was
  // paid for by the attempt that ran it. The cumulative cost is that of everything the evidence holds, as for the
  // question batches a resume reuses: carried tests included.
  const fresh = freshRecords()
  const costs = (records: StoredCheckRecords) => [...testCosts(records), discoveryCost].filter((cost): cost is AuditCostSummaryV1 => cost !== null)
  const cumulativeCost = addAuditCostSummaries(summarizeAuditExchangeCosts(exchanges), ...costs(ran))
  const newBatchIndexes = new Set(pending.map((entry) => entry.batchIndex))
  const cost = addAuditCostSummaries(summarizeAuditExchangeCosts(exchanges.filter((exchange) => newBatchIndexes.has(exchange.batchIndex))), ...costs(fresh))
  const correctProbeCount = matchVector.filter((entry) => entry === 1).length
  const incorrectProbeCount = matchVector.filter((entry) => entry === 0).length
  const parsedProbeCount = correctProbeCount + incorrectProbeCount
  const evidence: ProxyAuditEvidenceV1 = {
    ...evidenceHead(completedAt),
    tests: ALL_TESTS_FORMAT,
    ...confirmingEvidence,
    ...sellerThinkingEvidence,
    ...ran,
    ...(noRecord.length > 0 ? { noRecord } : {}),
    exchanges,
    ...resumeEvidence,
    // The questions' own result: the audit's verdict over every test is derived from it and the test records
    // (`verdictOf`), never stored in its place.
    result: {
      selectedProbeCount: input.reference.probes.length,
      parsedProbeCount,
      matchVector,
      matchVectorHash: fragment.matchVectorHash,
      stats: fragment.stats,
      verdict: questionsVerdict,
      verdictReason: questionsReason,
      outcomeReason: questionsOutcome,
      // The questions were not finished: the seller was skipped at this batch (stored above, not succeeded).
      ...(skip ? { unfinished: { batchIndex: skip.exchange.batchIndex, reason: skip.reason } } : {}),
      coverageRule: KBF_COVERAGE_RULE.id,
      cost,
      cumulativeCost,
    },
  }
  const evidenceHash = canonicalHashBytes32(evidence)
  const resolvedAuditId = input.auditId ?? deriveProxyAuditId({
    targetPeerId: input.target.peerId,
    referenceId: input.reference.referenceId,
    completedAt,
    evidenceHash,
  })
  const written = await writeProxyAuditEvidence(input.context.evidenceDir, resolvedAuditId, evidence)
  return settleAuditVerdict({
    peerId: input.target.peerId,
    displayName: input.target.displayName ?? null,
    agentId: input.target.onChainAgentId ? String(input.target.onChainAgentId) : null,
    service: input.service,
    status: questionsVerdict,
    questionsStatus: questionsVerdict,
    outcomeReason: questionsOutcome,
    questionsOutcomeReason: questionsOutcome,
    ...(input.confirming ? { confirming: [...input.confirming.checks] } : {}),
    ...(input.confirming?.reportedAt !== undefined ? { confirmingReportedAt: input.confirming.reportedAt } : {}),
    auditId: resolvedAuditId,
    parsedProbeCount,
    probeCount: input.reference.probes.length,
    correctProbeCount,
    incorrectProbeCount,
    correctRate: parsedProbeCount === 0 ? null : correctProbeCount / parsedProbeCount,
    // The question batches, and the requests of the tests this attempt ran.
    requestCount: exchanges.length + testRequestCount(fresh),
    cost,
    cumulativeCost,
    evidencePath: written.path,
    evidenceHash: written.evidenceHash,
    firstRequestAt: earliestAuditorTime([evidence]),
    stats: fragment.stats,
    coverageRule: KBF_COVERAGE_RULE.id,
    responseAuthVerified: authenticated,
    ...testSummaries(ran),
    // An extra set asks the questions only: its first set's tests are the ones that count (`extension-round.ts`).
    ...(runsTests ? { inactive: inactiveChecks(evidence) } : {}),
  })
}

/** These test records, each under its slot, in run order (`METHODS`); `keep` leaves some out. */
function inRunOrder(records: StoredCheckRecords, keep: (slot: CheckSlot) => boolean = () => true): StoredCheckRecords {
  const kept: Record<string, unknown> = {}
  for (const { check, record } of recordsOf(records)) {
    if (record != null && keep(check.slot)) kept[check.slot] = record
  }
  return kept
}

/** These test records as an audit's summary carries them, each under its slot, in run order. */
function testSummaries(records: StoredCheckRecords): Partial<CheckSummaries> {
  const summaries: Partial<CheckSummaries> = {}
  const add = <Slot extends CheckSlot>(check: ListedCheck<Slot>): void => {
    const record = records[check.slot]
    if (record != null) summaries[check.slot] = check.summarize(record)
  }
  for (const check of METHODS) add(check)
  return summaries
}

/** What these test records' requests cost, in run order. */
function testCosts(records: StoredCheckRecords): AuditCostSummaryV1[] {
  return recordsOf(records).flatMap(({ check, record }) => (record == null ? [] : [costOfRequests(check.paid(record))]))
}

/** The requests these test records sent, counting tries. */
function testRequestCount(records: StoredCheckRecords): number {
  return recordsOf(records).reduce((total, { check, record }) => total + (record == null ? 0 : requestCountOf(check.paid(record))), 0)
}

export async function readModelAuditCheckpoints(
  evidenceDir: string,
): Promise<Array<{ path: string; checkpoint: ModelAuditCheckpointV1 }>> {
  const directory = join(evidenceDir, '.checkpoints')
  let filenames: string[]
  try {
    filenames = await readdir(directory)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  const checkpointEntries = await Promise.all(filenames
    .filter((filename) => filename.endsWith('.json'))
    .map(async (filename) => {
      const path = join(directory, filename)
      const checkpoint = JSON.parse(await readFile(path, 'utf8')) as ModelAuditCheckpointV1 | { version: 1; kind: string }
      // A version 1 checkpoint was written before every test ran in one audit, and holds no test records: its
      // audit is not resumed, it restarts clean.
      if (checkpoint.version === 1 && checkpoint.kind === 'antseed-verifier-audit-checkpoint') return null
      if (checkpoint.version !== 2
        || checkpoint.kind !== 'antseed-verifier-audit-checkpoint'
        || typeof checkpoint.auditId !== 'string'
        || !Array.isArray(checkpoint.exchanges)
        || typeof checkpoint.records !== 'object' || checkpoint.records === null) {
        throw new Error(`invalid verifier audit checkpoint: ${path}`)
      }
      if (!checkpoint.runId || !checkpoint.epoch || !checkpoint.model) return null
      return { path, checkpoint }
    }))
  const checkpoints = checkpointEntries.filter((entry): entry is NonNullable<typeof entry> => entry !== null)
  return checkpoints.sort((left, right) => left.checkpoint.updatedAt.localeCompare(right.checkpoint.updatedAt))
}

async function executeProxyProbeBatch(
  context: ProxyVerificationContext & { signal: AbortSignal; describeDeadline?: () => string },
  target: PeerInfo,
  service: string,
  reference: KbfReferenceV1,
  probes: KbfProbe[],
  batchIndex: number,
  settings: SellerRequestSettings,
  onRateLimited?: () => void,
  sampling: AuditSamplingState = { omit: false },
): Promise<ProxyAuditEvidenceExchangeV1> {
  const promptVariantId = pickKbfPromptVariantId()
  let samplingOmitted = sampling.omit
  let thinkingOmitted = sampling.omitThinking === true
  const thinking = settings.thinking
  let { url, headers, body, request } = buildProxyBatchRequest(
    context, target, service, probes, promptVariantId, settings, samplingOmitted, thinkingOmitted,
  )
  const samplingEvidence = () => ({
    ...(samplingOmitted ? { omittedSamplingFields: [...KBF_OPTIONAL_SAMPLING_FIELDS] } : {}),
    ...(thinking && thinkingOmitted ? { omittedThinkingSuppression: true as const } : {}),
  })
  const startedAt = Date.now()
  let attemptCount = 0
  let lastFailure = 'proxy request failed'
  let lastOutcomeReason: VerificationOutcomeReasonV1 = transportReason(lastFailure)
  let lastResponse: ProxyAuditEvidenceExchangeV1['response'] = null
  const requestIds: string[] = []
  let lastRequestId: string | null = null
  const attemptCosts = [] as NonNullable<ProxyAuditEvidenceExchangeV1['attemptCosts']>
  let responseAuthRetryCount = 0
  let lowCoverageRetryCount = 0
  let best: ProxyAuditEvidenceExchangeV1 | null = null
  const finalizeBest = (exchange: ProxyAuditEvidenceExchangeV1): ProxyAuditEvidenceExchangeV1 => {
    const completedAt = Date.now()
    return {
      ...exchange,
      attemptCount,
      requestIds: [...requestIds],
      attemptCosts: [...attemptCosts],
      timing: { startedAt, completedAt, responseLatencyMs: Math.max(0, completedAt - startedAt) },
    }
  }
  const fetchFn = context.fetchFn ?? fetch
  const sleepFn = context.sleepFn ?? sleep
  const randomFn = context.randomFn ?? Math.random

  while (attemptCount < PROBE_REQUEST_ATTEMPTS && !context.signal.aborted) {
    attemptCount += 1
    const requestId = randomUUID()
    requestIds.push(requestId)
    lastRequestId = requestId
    const controller = new AbortController()
    const abortRequest = () => controller.abort()
    context.signal.addEventListener('abort', abortRequest, { once: true })
    const timer = setTimeout(() => controller.abort(), settings.requestTimeoutMs)
    try {
      const response = await fetchFn(url, {
        method: 'POST',
        headers: { ...headers, 'x-antseed-request-id': requestId },
        body,
        signal: controller.signal,
      })
      const responseBody = new Uint8Array(await response.arrayBuffer())
      const responseHeaders = Object.fromEntries(response.headers.entries())
      const attemptCost = parseProxyAuditExchangeCost(responseHeaders)
      if (attemptCost) attemptCosts.push(attemptCost)
      lastResponse = {
        statusCode: response.status,
        headers: responseHeaders,
        bodyBase64: Buffer.from(responseBody).toString('base64'),
        hash: canonicalHashBytes32({
          statusCode: response.status,
          headers: responseHeaders,
          bodyBase64: Buffer.from(responseBody).toString('base64'),
        }),
      }
      if (!response.ok) {
        context.responseAuthReader.noteProxyError?.(response, responseText(responseBody))
        lastFailure = `buyer proxy HTTP ${response.status}: ${responseText(responseBody).slice(0, 500)}`
        if (thinking && !thinkingOmitted
          && isKbfThinkingSuppressionRejection(response.status, responseText(responseBody))) {
          sampling.omitThinking = true
          thinkingOmitted = true
          ;({ url, headers, body, request } = buildProxyBatchRequest(
            context, target, service, probes, promptVariantId, settings, samplingOmitted, true,
          ))
          continue
        }
        if (!samplingOmitted && isKbfSamplingFieldRejection(response.status, responseText(responseBody))) {
          sampling.omit = true
          samplingOmitted = true
          ;({ url, headers, body, request } = buildProxyBatchRequest(
            context, target, service, probes, promptVariantId, settings, true, thinkingOmitted,
          ))
          continue
        }
        const classified = classifyProxyFailure(response.status, responseBody)
        lastOutcomeReason = {
          ...classified.outcomeReason,
          upstreamStatus: response.status,
          ...(classified.outcomeReason.requestId ? {} : { requestId: safeRequestId(responseBody) ?? requestId }),
        }
        if (batchIndex === 0 && classified.skipCode && !best) {
          const completedAt = Date.now()
          throw new VerificationSkipSignal(classified.skipCode, lastOutcomeReason.summary, lastOutcomeReason, {
            batchIndex,
            attemptCount,
            requestIds,
            probeIds: probes.map((probe) => probe.id),
            promptVariantId,
            ...samplingEvidence(),
            request,
            response: lastResponse,
            timing: { startedAt, completedAt, responseLatencyMs: Math.max(0, completedAt - startedAt) },
            answers: new Array<number | null>(probes.length).fill(null),
            matches: new Array<null>(probes.length).fill(null),
            status: 'failed',
            failureReason: lastFailure,
            cost: attemptCost,
            attemptCosts,
            outcomeReason: lastOutcomeReason,
            responseAuth: {
              requestId,
              status: 'missing',
              record: null,
              signedPreimages: null,
              failureReason: 'proxy batch was rejected before a successful authenticated response',
            },
          })
        }
        if (response.status === 429) onRateLimited?.()
        if (!classified.retryable) break
        if (attemptCount < PROBE_REQUEST_ATTEMPTS) {
          await sleepWithSignal(retryDelay(response, attemptCount, randomFn), context.signal, sleepFn)
          continue
        }
        break
      }
      // A reply cut off at the token limit scores nothing (`scoreQuestionBatch`); it is asked again below.
      const { truncated, answers, matches, malformedOutput } = scoreQuestionBatch(responseBody, probes)
      const completedAt = Date.now()
      const returnedRequestId = response.headers.get('x-antseed-request-id')
      const responseAuth = returnedRequestId === requestId
        ? await context.responseAuthReader.waitForVerified({
          requestId,
          sellerPeerId: target.peerId,
          advertisedService: service,
          // The bank's names plus the model's current ones: a seller may sign a name added later.
          serviceAliases: [...reference.serviceAliases, ...currentServiceNames(reference.referenceModel)],
          signal: context.signal,
        })
        : {
          requestId,
          status: returnedRequestId ? 'invalid' as const : 'missing' as const,
          responseAuth: null,
          signedPreimages: null,
          failureReason: returnedRequestId
            ? `buyer proxy request ID mismatch (${returnedRequestId} != ${requestId})`
            : 'successful buyer proxy response omitted x-antseed-request-id',
        }
      if (responseAuth.status !== 'verified' && responseAuthRetryCount < 1 && !context.signal.aborted) {
        responseAuthRetryCount += 1
        lastFailure = responseAuth.failureReason ?? 'successful response lacked verified ResponseAuth'
        lastOutcomeReason = responseAuthReason(responseAuth.status, lastFailure, requestId)
        await sleepWithSignal(PROBE_RETRY_BASE_DELAY_MS, context.signal, sleepFn)
        continue
      }
      const candidate: ProxyAuditEvidenceExchangeV1 = {
        batchIndex,
        attemptCount,
        requestIds: [...requestIds],
        probeIds: probes.map((probe) => probe.id),
        promptVariantId,
        ...samplingEvidence(),
        request,
        response: lastResponse,
        timing: { startedAt, completedAt, responseLatencyMs: Math.max(0, completedAt - startedAt) },
        answers,
        matches,
        status: 'succeeded',
        failureReason: null,
        cost: attemptCost,
        attemptCosts: [...attemptCosts],
        outcomeReason: responseAuth.status === 'verified'
          ? truncated ? truncatedOutputReason(requestId) : malformedOutput ? malformedOutputReason(requestId) : null
          : responseAuthReason(responseAuth.status, responseAuth.failureReason, requestId),
        responseAuth: {
          requestId: responseAuth.requestId,
          status: responseAuth.status,
          record: responseAuth.responseAuth ? exportedResponseAuthRecord(responseAuth.responseAuth) : null,
          signedPreimages: responseAuth.signedPreimages ? {
            ...responseAuth.signedPreimages,
            hashAlgorithm: 'keccak256',
          } : null,
          failureReason: responseAuth.failureReason,
        },
      }
      if (!best || isBetterBatchAttempt(candidate, best)) best = candidate
      // A batch with any answer missing or unreadable is asked again (up to twice;
      // the KBF reference code only re-asks when more than half are missing) and
      // the attempt with the most scoreable answers is kept. Every request ID and
      // cost is recorded.
      if (responseAuth.status === 'verified'
        && lowCoverageRetryCount < KBF_LOW_COVERAGE_RETRIES
        && attemptCount < PROBE_REQUEST_ATTEMPTS
        && hasMissingKbfAnswers(best.matches)) {
        lowCoverageRetryCount += 1
        await sleepWithSignal(PROBE_RETRY_BASE_DELAY_MS, context.signal, sleepFn)
        continue
      }
      return finalizeBest(best)
    } catch (error) {
      if (error instanceof VerificationSkipSignal) throw error
      lastFailure = context.signal.aborted
        ? deadlineText(context)
        : controller.signal.aborted
          ? `buyer proxy request timed out after ${settings.requestTimeoutMs}ms`
        : asError(error).message
      lastOutcomeReason = context.signal.aborted
        ? deadlineReason(deadlineText(context))
        : controller.signal.aborted
          ? requestTimeoutReason(settings.requestTimeoutMs)
          : lastOutcomeReason.summary === 'proxy request failed'
            ? transportReason(lastFailure)
            : lastOutcomeReason
      if (!context.signal.aborted && attemptCount < PROBE_REQUEST_ATTEMPTS) {
        const delay = boundedBackoff(attemptCount, randomFn)
        await sleepWithSignal(delay, context.signal, sleepFn)
      }
    } finally {
      clearTimeout(timer)
      context.signal.removeEventListener('abort', abortRequest)
    }
  }
  if (best) return finalizeBest(best)
  if (context.signal.aborted) {
    lastFailure = deadlineText(context)
    lastOutcomeReason = deadlineReason(lastFailure)
  }
  const completedAt = Date.now()
  return {
    batchIndex,
    attemptCount,
    requestIds,
    probeIds: probes.map((probe) => probe.id),
    promptVariantId,
    ...samplingEvidence(),
    request,
    response: lastResponse,
    timing: { startedAt, completedAt, responseLatencyMs: Math.max(0, completedAt - startedAt) },
    answers: new Array<number | null>(probes.length).fill(null),
    matches: new Array<null>(probes.length).fill(null),
    status: 'failed',
    failureReason: lastFailure,
    cost: attemptCosts.at(-1) ?? null,
    attemptCosts,
    outcomeReason: lastOutcomeReason,
    responseAuth: {
      requestId: lastRequestId,
      status: 'missing',
      record: null,
      signedPreimages: null,
      failureReason: 'proxy batch did not complete successfully',
    },
  }
}

/**
 * The seller's thinking suppression for this audit: discovered once per run for each seller and
 * service (`fresh` for the audit that sent the discovery requests), then shared by its other audits.
 */
async function sellerThinkingFor(
  context: ProxyVerificationContext,
  target: PeerInfo,
  service: string,
  reference: KbfReferenceV1,
  sampling: AuditSamplingState,
): Promise<{ record: SellerThinkingDiscoveryV1; fresh: boolean }> {
  const cache = context.sellerThinking!
  const key = `${peerComparisonKey(target.peerId)}\u0000${service}`
  const cached = cache.get(key)
  if (cached) return { record: await cached, fresh: false }
  const discovered = discoverSellerThinking(context, target, service, reference, sampling)
  cache.set(key, discovered)
  const record = await discovered
  // A failed discovery (the seller was down for a moment) is not reused: the next audit of the
  // seller discovers again instead of sending its batches without suppression.
  if (record.strategy === null && cache.get(key) === discovered) cache.delete(key)
  return { record, fresh: true }
}

/** Waits between the tries of one discovery strategy after a 429, 5xx or network error. */
const DISCOVERY_RETRY_DELAYS_MS = [5_000, 15_000] as const
/**
 * Strategies in a row that must fail every try with no answer before the seller counts as down and
 * the remaining strategies are not sent. One failed strategy is not enough: a single 502 from a
 * seller that answers its first batch seconds later would drop its discovery.
 */
const DISCOVERY_OUTAGE_STRATEGIES = 2

/**
 * `discover_thinking_strategy` from the KBF reference code, run on the seller as the reference code
 * runs it on every endpoint it queries: each strategy is sent the fixed ten-question batch, and the
 * first giving at least 5 answers with zero reasoning tokens is kept (`bare` may think); else `bare`
 * with 50x the token budget. When none works (the seller is down, or refuses every request), the
 * audit sends the reference's suppression as before and its batches record what went wrong. Never
 * rejects.
 */
async function discoverSellerThinking(
  context: ProxyVerificationContext,
  target: PeerInfo,
  service: string,
  reference: KbfReferenceV1,
  sampling: AuditSamplingState,
): Promise<SellerThinkingDiscoveryV1> {
  const fetchFn = context.fetchFn ?? fetch
  const sleepFn = context.sleepFn ?? sleep
  const randomFn = context.randomFn ?? Math.random
  const url = `${context.proxy.baseUrl}/v1/chat/completions`
  const overall = new AbortController()
  const stopDiscovery = () => overall.abort()
  const overallTimer = setTimeout(stopDiscovery, context.auditTimeoutMs)
  context.responseAuthReader.failed?.addEventListener('abort', stopDiscovery, { once: true })
  const sent: Array<Pick<SellerThinkingDiscoveryAttemptV1, 'requestIds' | 'attemptCosts' | 'signedRequest'>> = []
  // The audit rules' setting for the model (`THINKING_TABLE_RULE`): the seller is asked with it, never with a chosen one.
  const table = auditThinkingForBank(reference.referenceModel, reference)
  // A seller that failed every try of DISCOVERY_OUTAGE_STRATEGIES strategies in a row with no answer
  // (transport error or 5xx) is down, not refusing a field: the remaining strategies are not sent,
  // and the batches record the outage.
  let unreachable: { status: number | null; failure: string } | null = null
  let outages = 0
  const probe: ThinkingDiscoveryProbe = async ({ request, maxTokens }) => {
    const record: Pick<SellerThinkingDiscoveryAttemptV1, 'requestIds' | 'attemptCosts' | 'signedRequest'> = {
      requestIds: [] as string[], attemptCosts: [] as SellerThinkingDiscoveryAttemptV1['attemptCosts'],
    }
    sent.push(record)
    if (unreachable) return { ok: false, ...unreachable, failure: `not sent, seller unreachable: ${unreachable.failure}` }
    let failure: { status: number | null; failure: string } = { status: null, failure: 'not attempted' }
    // As in the reference code: 429, 5xx and network errors are tried up to three times, and any
    // other 4xx means the seller refuses this strategy.
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      if (overall.signal.aborted) {
        return { ok: false, status: null, failure: `thinking discovery exceeded ${context.auditTimeoutMs}ms` }
      }
      const requestId = randomUUID()
      record.requestIds.push(requestId)
      const chat = buildKbfChatRequestBody(service, THINKING_DISCOVERY_PROBES, { maxTokens })
      const payload: Record<string, unknown> = {
        ...chat,
        ...(request.assistantPrefill
          ? { messages: [...chat.messages, { role: 'assistant', content: request.assistantPrefill }] }
          : {}),
        ...request.overrides,
        temperature: 0,
        stream: false,
      }
      if (sampling.omit) for (const field of KBF_OPTIONAL_SAMPLING_FIELDS) delete payload[field]
      const controller = new AbortController()
      const abort = () => controller.abort()
      overall.signal.addEventListener('abort', abort, { once: true })
      // A seller that is not suppressed yet is still thinking, so this is the slowest request sent.
      const timer = setTimeout(abort, THINKING_DISCOVERY_TIMEOUT_MS)
      try {
        const { response, responseBody } = await context.batchLimiter.run(async () => {
          const response = await fetchFn(url, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-antseed-pin-peer': target.peerId,
              'x-antseed-request-id': requestId,
              // Under the table the seller's signed request is kept, so what it was asked can be checked later.
              ...(table ? { 'x-antseed-capture-response-auth-preimages': '1' } : {}),
            },
            body: new TextEncoder().encode(JSON.stringify(payload)),
            signal: controller.signal,
          })
          return { response, responseBody: new Uint8Array(await response.arrayBuffer()) }
        })
        const cost = parseProxyAuditExchangeCost(Object.fromEntries(response.headers.entries()))
        if (cost) record.attemptCosts.push(cost)
        // The buyer proxy's 424 is a seller's 2xx that said it failed: an answer with nothing in it, not a refused setting.
        if (response.ok || response.status === 424) {
          outages = 0
          const billed = billedOutputTokensOf(responseText(responseBody))
          // The reasoning count from the reply the seller signed (its own API's usage, before the proxy translates it
          // back), else from the proxy's reply; a reply that reports none has an unknown count, never 0.
          const signed = table ? await signedDiscoveryRequest(context, target, service, reference, requestId, response, request, overall.signal) : null
          if (signed) record.signedRequest = signed.record
          return {
            ok: true,
            content: extractCompletionText(responseBody),
            reasoningTokens: signed?.reasoningTokens !== undefined ? signed.reasoningTokens : reportedReasoningTokens(responseText(responseBody)),
            truncated: isKbfTokenLimitFinishReason(kbfResponseFinishReason(responseText(responseBody))),
            // Recorded only: reasoning a host shows while itemising none, and what the reply bills.
            reasoningShown: reasoningShownInReply(responseText(responseBody)),
            ...(billed !== undefined ? { billedOutputTokens: billed } : {}),
          }
        }
        const text = responseText(responseBody)
        context.responseAuthReader.noteProxyError?.(response, text)
        failure = { status: response.status, failure: sanitizeOutcomeSummary(text.slice(0, 300)) }
        if (!sampling.omit && isKbfSamplingFieldRejection(response.status, text)) {
          sampling.omit = true
          continue
        }
        if (response.status !== 429 && response.status < 500) {
          outages = 0
          return { ok: false, ...failure }
        }
      } catch (error) {
        failure = {
          status: null,
          failure: controller.signal.aborted && !overall.signal.aborted
            ? `request timed out after ${THINKING_DISCOVERY_TIMEOUT_MS}ms`
            : asError(error).message,
        }
      } finally {
        clearTimeout(timer)
        overall.signal.removeEventListener('abort', abort)
      }
      if (attempt < 3) {
        const delay = DISCOVERY_RETRY_DELAYS_MS[attempt - 1]!
        await sleepWithSignal(Math.round(delay * (0.75 + randomFn() * 0.5)), overall.signal, sleepFn)
      }
    }
    if (failure.status === null || failure.status >= 500 || failure.status === 429) {
      outages += 1
      if (outages >= DISCOVERY_OUTAGE_STRATEGIES) unreachable = failure
    }
    return { ok: false, ...failure }
  }
  const withRequests = (attempts: ThinkingDiscoveryError['attempts']): SellerThinkingDiscoveryAttemptV1[] => attempts.map((attempt, index) => ({
    ...attempt,
    requestIds: sent[index]?.requestIds ?? [],
    attemptCosts: sent[index]?.attemptCosts ?? [],
    ...(sent[index]?.signedRequest ? { signedRequest: sent[index]!.signedRequest } : {}),
  }))
  const budget = reference.queryProfile.maxTokensPerRequest
  try {
    const result = table
      ? await checkThinkingSetting({
        model: service,
        label: `seller ${target.peerId}`,
        probe,
        primary: chatStrategyForLevel(table.level),
        fallback: table.fallback ? chatStrategyForLevel(table.fallback) : null,
      })
      : await discoverThinkingSuppression({
        model: service,
        label: `seller ${target.peerId}`,
        // Audits always send OpenAI Chat Completions to the buyer proxy.
        supportsPrefill: true,
        // The reference's own setting first, so the seller is asked as the reference was wherever it accepts that.
        referenceStrategy: referenceDiscoveryStrategy(reference),
        probe,
      })
    return {
      method: 'kbf-reference-code-2026-09-30',
      rule: table ? THINKING_TABLE_RULE : THINKING_REFERENCE_FIRST_RULE,
      strategy: result.strategy,
      maxTokens: Math.max(budget, result.maxTokens ?? 0),
      attempts: withRequests(result.attempts),
    }
  } catch (error) {
    return {
      method: 'kbf-reference-code-2026-09-30',
      rule: table ? THINKING_TABLE_RULE : THINKING_REFERENCE_FIRST_RULE,
      strategy: null,
      maxTokens: budget,
      attempts: withRequests(error instanceof ThinkingDiscoveryError ? error.attempts : []),
      failure: sanitizeOutcomeSummary(asError(error).message),
    }
  } finally {
    clearTimeout(overallTimer)
    context.responseAuthReader.failed?.removeEventListener('abort', stopDiscovery)
  }
}

/**
 * The signed request of one thinking-setting check: the seller's ResponseAuth for it, whether the request it signed
 * carries the setting it was asked with (`requestCarries`), and the reasoning count of the reply it signed (null when
 * that reply itemises none: unknown). Undefined `reasoningTokens` when nothing was signed.
 */
async function signedDiscoveryRequest(
  context: ProxyVerificationContext,
  target: PeerInfo,
  service: string,
  reference: KbfReferenceV1,
  requestId: string,
  response: Response,
  request: ThinkingStrategyRequest,
  signal: AbortSignal,
): Promise<{ record: NonNullable<SellerThinkingDiscoveryAttemptV1['signedRequest']>; reasoningTokens?: number | null }> {
  const returned = response.headers.get('x-antseed-request-id')
  if (returned !== requestId) {
    return { record: { status: returned ? 'invalid' : 'missing', carriesSetting: null, signedPreimages: null } }
  }
  const auth = await context.responseAuthReader.waitForVerified({
    requestId,
    sellerPeerId: target.peerId,
    advertisedService: service,
    serviceAliases: [...reference.serviceAliases, ...currentServiceNames(reference.referenceModel)],
    signal,
  })
  const preimages = auth.status === 'verified' && auth.signedPreimages ? { ...auth.signedPreimages, hashAlgorithm: 'keccak256' as const } : null
  if (!preimages) return { record: { status: auth.status, carriesSetting: null, signedPreimages: null } }
  try {
    const sent = decodeHttpRequest(Buffer.from(preimages.requestBase64, 'base64'))
    const answered = decodeHttpResponse(Buffer.from(preimages.responseBase64, 'base64'))
    const setting: ThinkingSetting = { source: 'discovery', strategy: null, overrides: request.overrides }
    const carriesSetting = requestCarries(JSON.parse(new TextDecoder().decode(sent.body)), setting, requestApiOf(sent.path))
    const reading = readOutput(sent.body, { statusCode: answered.statusCode, body: answered.body })
    return { record: { status: 'verified', carriesSetting, signedPreimages: preimages }, reasoningTokens: reading.reasoningTokens }
  } catch {
    return { record: { status: 'verified', carriesSetting: false, signedPreimages: preimages } }
  }
}

/** Request settings for a seller's batches: its discovered suppression, or the reference's. */
function sellerRequestSettings(
  context: ProxyVerificationContext,
  reference: KbfReferenceV1,
  discovery: SellerThinkingDiscoveryV1 | null,
): SellerRequestSettings {
  const base = {
    queryProfile: reference.queryProfile,
    maxTokens: reference.queryProfile.maxTokensPerRequest,
    requestTimeoutMs: context.requestTimeoutMs,
  }
  // The questions' setting, from their declaration: the seller's discovered one, or the bank's when it has none.
  const thinking = asSuppression(resolveThinking(QUESTIONS_CHECK.thinking, { model: reference.referenceModel, bank: reference, discovery }).seller)
  if (!discovery || discovery.strategy === null) return { ...base, thinking }
  return {
    ...base,
    thinking,
    maxTokens: discovery.maxTokens,
    // A seller that thinks on every request gets as long per request as discovery gave it.
    requestTimeoutMs: discovery.strategy === 'bare-expanded'
      ? Math.max(context.requestTimeoutMs, THINKING_DISCOVERY_TIMEOUT_MS)
      : context.requestTimeoutMs,
  }
}

function summarizeDiscoveryCosts(attempts: SellerThinkingDiscoveryAttemptV1[]): AuditCostSummaryV1 {
  const priced = attempts.flatMap((attempt) => attempt.attemptCosts)
  const answered = attempts.filter((attempt) => attempt.requestIds.length > 0)
  return {
    inputTokens: priced.reduce((total, cost) => total + cost.inputTokens, 0),
    outputTokens: priced.reduce((total, cost) => total + cost.outputTokens, 0),
    totalTokens: priced.reduce((total, cost) => total + cost.totalTokens, 0),
    estimatedCostUsd: priced.reduce((total, cost) => total + cost.estimatedCostUsd, 0),
    pricedExchangeCount: answered.filter((attempt) => attempt.attemptCosts.length > 0).length,
    missingCostExchangeCount: answered.filter((attempt) => attempt.attemptCosts.length === 0).length,
  }
}

function classifyProxyFailure(
  statusCode: number,
  body: Uint8Array,
): {
  retryable: boolean
  skipCode: VerificationSkipCode | null
  outcomeReason: VerificationOutcomeReasonV1
} {
  const text = responseText(body)
  let code = ''
  let message = text
  let requestId: string | undefined
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>
    const error = parsed.error
    if (error && typeof error === 'object') {
      const record = error as Record<string, unknown>
      code = typeof record.code === 'string' ? record.code : ''
      message = typeof record.message === 'string' ? record.message : text
      requestId = typeof record.request_id === 'string' ? record.request_id : undefined
    } else if (typeof error === 'string') {
      message = error
    }
    if (!code && typeof parsed.code === 'string') code = parsed.code
    if (typeof parsed.message === 'string') message = parsed.message
    if (!requestId && typeof parsed.request_id === 'string') requestId = parsed.request_id
  } catch {
    // Plain-text proxy errors are supported for compatibility with older buyers.
  }

  const normalizedMessage = message.toLowerCase()
  const base = { affectedBatchCount: 1, totalBatchCount: 1, ...(code ? { providerCode: code } : {}), ...(requestId ? { requestId } : {}) }

  if (statusCode === 429 || normalizedMessage.includes('max concurrency') || normalizedMessage.includes('throttl')) {
    return {
      retryable: true,
      skipCode: null,
      outcomeReason: {
        ...base,
        code: 'rate_limited',
        summary: sanitizeOutcomeSummary(message),
        retryable: true,
        source: 'transport',
        nextAction: 'retry later',
      },
    }
  }
  if (normalizedMessage.includes('temporarily unavailable') || normalizedMessage.includes('temporary unavailable')) {
    return {
      retryable: true,
      skipCode: null,
      outcomeReason: {
        ...base,
        code: 'temporarily_unavailable',
        summary: sanitizeOutcomeSummary(message),
        retryable: true,
        source: 'provider',
        nextAction: 'retry later',
      },
    }
  }
  if (normalizedMessage.includes('lock confirmation timed out')) {
    return {
      retryable: true,
      skipCode: null,
      outcomeReason: {
        ...base,
        code: 'payment_lock_timeout',
        summary: sanitizeOutcomeSummary(message),
        retryable: true,
        source: 'payment',
        nextAction: 'restart or repair payment channel',
      },
    }
  }
  if (code === 'GROUP_DELETED' || normalizedMessage.includes('api key') && normalizedMessage.includes('deleted')) {
    return {
      retryable: false,
      skipCode: 'upstream_credentials_invalid',
      outcomeReason: {
        ...base,
        code: 'upstream_credentials_invalid',
        summary: sanitizeOutcomeSummary(message),
        retryable: false,
        source: 'provider',
        nextAction: 'seller must repair credentials',
      },
    }
  }
  const adapterProfileMismatch = (statusCode === 400 || statusCode === 422)
    && /^unsupported chat feature for claude messages:\s*(n|reasoning)\s*$/.test(normalizedMessage.trim())
  if (adapterProfileMismatch || normalizedMessage.includes('invalid temperature')
    || normalizedMessage.includes('invalid request parameter')
    || normalizedMessage.includes('only 0.6 is allowed')) {
    return {
      retryable: false,
      skipCode: 'request_profile_incompatible',
      outcomeReason: {
        ...base,
        code: 'request_profile_incompatible',
        summary: sanitizeOutcomeSummary(message),
        retryable: false,
        source: 'request_profile',
        nextAction: adapterProfileMismatch ? 'inspect verifier evidence' : 'seller must support canonical request profile',
      },
    }
  }

  if ((statusCode === 400 || statusCode === 404)
    && (code === 'model_not_found' || message.includes('is not served by this peer')
      // The seller's upstream no longer knows the model it advertises (e.g. "Unknown model: claude-sonnet-5.5").
      || /\b(unknown|invalid|unsupported) model\b|\bmodel\b[^.]{0,40}\b(does not exist|not found)\b/i.test(message))) {
    return {
      retryable: false,
      skipCode: 'stale_model_advertisement',
      outcomeReason: {
        ...base,
        code: 'stale_model_advertisement',
        summary: `peer advertised ${extractQuotedService(message) ?? 'the requested model'} but rejected it as unavailable`,
        retryable: false,
        source: 'provider',
        nextAction: 'seller must support canonical request profile',
      },
    }
  }
  return {
    retryable: isRetryableStatus(statusCode),
    skipCode: null,
    outcomeReason: {
      ...base,
      code: 'transport_error',
      summary: sanitizeOutcomeSummary(message),
      retryable: isRetryableStatus(statusCode),
      source: 'transport',
      nextAction: isRetryableStatus(statusCode) ? 'retry later' : 'inspect verifier evidence',
    },
  }
}

function extractQuotedService(message: string): string | null {
  return message.match(/Service\s+"([^"]+)"\s+is not served by this peer/i)?.[1] ?? null
}

/**
 * Each audit batch uses a crypto-random prompt variant so audit traffic has
 * no constant system prompt or header a seller could fingerprint. The id is
 * recorded on the exchange so third parties can re-parse the response.
 */
function pickKbfPromptVariantId(): string {
  return KBF_PROMPT_VARIANT_IDS[randomInt(KBF_PROMPT_VARIANT_IDS.length)]!
}

/** Exact buyer-proxy request body for one KBF probe batch; auditors and verifiers rebuild it identically. */
export function buildKbfProbeRequestBody(
  service: string,
  queryProfile: KbfReferenceV1['queryProfile'],
  probes: readonly KbfProbe[],
  promptVariantId: string,
  omitSampling = false,
  thinking: KbfThinkingSuppression | null = null,
  maxTokens = queryProfile.maxTokensPerRequest,
): Uint8Array {
  // Audits send the canonical KBF body plus the seller's own thinking suppression
  // (or the reference's), and a larger budget for a seller that thinks anyway, as
  // the KBF reference code does for every endpoint. Other reference-endpoint
  // settings (omitted fields, provider pins) never reach sellers.
  const chat = buildKbfChatRequestBody(service, probes, {
    maxTokens,
    variantId: promptVariantId,
  })
  const requestBody: Record<string, unknown> = {
    ...chat,
    ...(thinking?.assistantPrefill
      ? { messages: [...chat.messages, { role: 'assistant', content: thinking.assistantPrefill }] }
      : {}),
    ...thinking?.overrides,
    // No top_p: the KBF reference code sends only model, messages, temperature and
    // max_tokens, and several upstreams reject top_p (Kimi K3, Opus 5, Opus 4.6).
    temperature: queryProfile.auditTemperature,
    stream: false,
  }
  if (omitSampling) for (const field of KBF_OPTIONAL_SAMPLING_FIELDS) delete requestBody[field]
  return new TextEncoder().encode(JSON.stringify(requestBody))
}

function buildProxyBatchRequest(
  context: ProxyVerificationContext,
  target: PeerInfo,
  service: string,
  probes: KbfProbe[],
  promptVariantId: string,
  settings: SellerRequestSettings,
  omitSampling: boolean,
  omitThinking = false,
): {
  url: string
  headers: Record<string, string>
  body: Uint8Array
  request: ProxyAuditEvidenceExchangeV1['request']
} {
  const url = `${context.proxy.baseUrl}/v1/chat/completions`
  const headers = {
    'content-type': 'application/json',
    'x-antseed-pin-peer': target.peerId,
    'x-antseed-capture-response-auth-preimages': '1',
  }
  const body = buildKbfProbeRequestBody(
    service, settings.queryProfile, probes, promptVariantId, omitSampling,
    omitThinking ? null : settings.thinking, settings.maxTokens,
  )
  const bodyBase64 = Buffer.from(body).toString('base64')
  return {
    url,
    headers,
    body,
    request: {
      method: 'POST',
      url,
      headers,
      bodyBase64,
      hash: canonicalHashBytes32({ method: 'POST', url, headers, bodyBase64 }),
    },
  }
}

function notAttemptedExchange(
  context: ProxyVerificationContext,
  target: PeerInfo,
  service: string,
  probes: KbfProbe[],
  batchIndex: number,
  settings: SellerRequestSettings,
  terminalReason: VerificationOutcomeReasonV1,
): ProxyAuditEvidenceExchangeV1 {
  const promptVariantId = pickKbfPromptVariantId()
  const { request } = buildProxyBatchRequest(context, target, service, probes, promptVariantId, settings, false)
  const now = Date.now()
  return {
    batchIndex,
    attemptCount: 0,
    requestIds: [],
    probeIds: probes.map((probe) => probe.id),
    promptVariantId,
    request,
    response: null,
    timing: { startedAt: now, completedAt: now, responseLatencyMs: 0 },
    answers: new Array<number | null>(probes.length).fill(null),
    matches: new Array<null>(probes.length).fill(null),
    status: 'failed',
    failureReason: `not attempted after terminal first-batch failure: ${terminalReason.summary}`,
    cost: null,
    attemptCosts: [],
    outcomeReason: terminalReason,
    responseAuth: {
      requestId: null,
      status: 'missing',
      record: null,
      signedPreimages: null,
      failureReason: 'batch was not attempted after terminal first-batch failure',
    },
  }
}

function isReusableExchange(exchange: ProxyAuditEvidenceExchangeV1): boolean {
  return exchange.status === 'succeeded'
    && exchange.responseAuth.status === 'verified'
    && exchange.responseAuth.signedPreimages !== null
    && exchange.outcomeReason?.code !== 'malformed_output'
    && exchange.answers.length === exchange.probeIds.length
    && exchange.matches.length === exchange.probeIds.length
}

function summarizeUndeterminedReason(
  exchanges: ProxyAuditEvidenceExchangeV1[],
  totalBatchCount: number,
): VerificationOutcomeReasonV1 {
  const reasons = exchanges.flatMap((exchange) => {
    if (exchange.status === 'succeeded') {
      if (exchange.outcomeReason) return [exchange.outcomeReason]
      if (exchange.responseAuth.status !== 'verified') {
        return [responseAuthReason(
          exchange.responseAuth.status,
          exchange.responseAuth.failureReason,
          exchange.responseAuth.requestId,
        )]
      }
      return []
    }
    return exchange.status === 'failed'
      ? [exchange.outcomeReason ?? transportReason(exchange.failureReason ?? 'proxy batch failed')]
      : []
  })
  const grouped = new Map<string, { reason: VerificationOutcomeReasonV1; count: number }>()
  for (const reason of reasons) {
    const current = grouped.get(reason.code)
    if (current) current.count += 1
    else grouped.set(reason.code, { reason, count: 1 })
  }
  const dominant = [...grouped.values()].sort((left, right) => right.count - left.count)[0]
    ?? { reason: transportReason('insufficient authenticated probe coverage'), count: totalBatchCount }
  const suffix = grouped.size > 1
    ? `; ${grouped.size - 1} additional reason type(s)`
    : ''
  return {
    ...dominant.reason,
    summary: `${dominant.reason.summary}${suffix}`,
    retryable: reasons.length > 0 && reasons.every((reason) => reason.retryable),
    affectedBatchCount: reasons.length,
    totalBatchCount,
    nextAction: reasons.some((reason) => reason.source === 'payment')
      ? 'restart or repair payment channel'
      : reasons.some((reason) => reason.code === 'malformed_output')
        ? 'seller must return parseable output'
      : 'resume audit',
  }
}

/** A reply that stopped at the token limit: the seller's model was still writing, so it is not scored. */
function truncatedOutputReason(requestId: string): VerificationOutcomeReasonV1 {
  return {
    code: 'malformed_output',
    summary: 'successful authenticated response stopped at the token limit, so its answers are not scored',
    retryable: false,
    source: 'provider',
    affectedBatchCount: 1,
    totalBatchCount: 1,
    nextAction: 'seller must return parseable output',
    requestId,
  }
}

function malformedOutputReason(requestId: string): VerificationOutcomeReasonV1 {
  return {
    code: 'malformed_output',
    summary: 'successful authenticated response contained no parseable final answers',
    retryable: false,
    source: 'provider',
    affectedBatchCount: 1,
    totalBatchCount: 1,
    nextAction: 'seller must return parseable output',
    requestId,
  }
}

function deadlineText(context: { auditTimeoutMs: number; describeDeadline?: () => string }): string {
  return context.describeDeadline?.() ?? `${AUDIT_IDLE_TEXT} ${context.auditTimeoutMs}ms`
}

function deadlineReason(summary: string): VerificationOutcomeReasonV1 {
  return {
    code: 'deadline_exceeded',
    summary,
    retryable: true,
    source: 'transport',
    affectedBatchCount: 1,
    totalBatchCount: 1,
    nextAction: 'resume audit',
  }
}

function requestTimeoutReason(timeoutMs: number): VerificationOutcomeReasonV1 {
  return {
    code: 'request_timeout',
    summary: `buyer proxy request timed out after ${timeoutMs}ms`,
    retryable: true,
    source: 'transport',
    affectedBatchCount: 1,
    totalBatchCount: 1,
    nextAction: 'resume audit',
  }
}

function responseAuthReason(
  status: 'missing' | 'invalid',
  failureReason: string | null,
  requestId: string | null,
): VerificationOutcomeReasonV1 {
  return {
    code: status === 'missing' ? 'response_auth_missing' : 'response_auth_invalid',
    summary: sanitizeOutcomeSummary(failureReason ?? `ResponseAuth ${status}`),
    retryable: true,
    source: 'response_auth',
    affectedBatchCount: 1,
    totalBatchCount: 1,
    nextAction: 'resume audit',
    ...(requestId ? { requestId } : {}),
  }
}

function transportReason(summary: string): VerificationOutcomeReasonV1 {
  return {
    code: 'transport_error',
    summary: sanitizeOutcomeSummary(summary),
    retryable: true,
    source: 'transport',
    affectedBatchCount: 1,
    totalBatchCount: 1,
    nextAction: 'retry later',
  }
}

function retryDelay(response: Response, attemptCount: number, randomFn: () => number): number {
  const retryAfter = response.headers.get('retry-after')
  if (retryAfter) {
    const seconds = Number(retryAfter)
    if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1_000, PROBE_RETRY_MAX_DELAY_MS)
    const date = Date.parse(retryAfter)
    if (Number.isFinite(date)) return Math.min(Math.max(0, date - Date.now()), PROBE_RETRY_MAX_DELAY_MS)
  }
  return boundedBackoff(attemptCount, randomFn)
}

function boundedBackoff(attemptCount: number, randomFn: () => number): number {
  const base = Math.min(PROBE_RETRY_BASE_DELAY_MS * 2 ** Math.max(0, attemptCount - 1), PROBE_RETRY_MAX_DELAY_MS)
  return Math.max(1, Math.round(base * (0.75 + randomFn() * 0.5)))
}

function safeRequestId(body: Uint8Array): string | null {
  try {
    const parsed = JSON.parse(responseText(body)) as Record<string, unknown>
    if (typeof parsed.request_id === 'string') return parsed.request_id.slice(0, 128)
    const error = parsed.error
    if (error && typeof error === 'object' && !Array.isArray(error)) {
      const requestId = (error as Record<string, unknown>).request_id
      if (typeof requestId === 'string') return requestId.slice(0, 128)
    }
  } catch {
    return null
  }
  return null
}

/** Verified responses beat unverified ones; then the attempt with more scoreable answers wins. */
function isBetterBatchAttempt(candidate: ProxyAuditEvidenceExchangeV1, current: ProxyAuditEvidenceExchangeV1): boolean {
  const verified = (exchange: ProxyAuditEvidenceExchangeV1) => exchange.responseAuth.status === 'verified'
  if (verified(candidate) !== verified(current)) return verified(candidate)
  const scored = (exchange: ProxyAuditEvidenceExchangeV1) => exchange.matches.filter((match) => match !== null).length
  return scored(candidate) > scored(current)
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500
}

function responseText(body: Uint8Array): string {
  return new TextDecoder().decode(body)
}

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

async function sleepWithSignal(
  delayMs: number,
  signal: AbortSignal,
  sleepFn: (delayMs: number) => Promise<void>,
): Promise<void> {
  if (signal.aborted) return
  let abort!: () => void
  const aborted = new Promise<void>((resolve) => { abort = resolve })
  signal.addEventListener('abort', abort, { once: true })
  try {
    await Promise.race([sleepFn(delayMs), aborted])
  } finally {
    signal.removeEventListener('abort', abort)
  }
}
